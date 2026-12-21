const groups = ['bills', 'work', 'flag', 'review'];
const format = n => n.toLocaleString('en-US');

export async function scanInbox(request, progress, cancelled, names = {}) {
  const matches = new Map();
  const batches = [];
  let link;
  for (const group of groups) {
    const seen = new Set();
    let pageToken;
    do {
      if (cancelled()) return;
      progress(names[group] || group, matches.size);
      const page = await request('cleanup-scan', { group, pageToken });
      if (cancelled()) return;
      if (!page.link || (link && page.link !== link)) throw new Error('Gmail connection changed. Start again.');
      link = page.link;
      const ids = [];
      for (const row of page.matches) {
        if (matches.has(row.id)) continue;
        matches.set(row.id, { ...row, group });
        ids.push(row.id);
      }
      if (ids.length) batches.push({ group, ids, ticket: page.ticket });
      pageToken = page.next;
      if (pageToken && seen.has(pageToken)) throw new Error('Gmail repeated a page. Start again.');
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
  }
  return { matches, batches };
}

export function setupCleanup(request, task, names) {
  const $ = id => document.getElementById(id);
  const status = $('sortStatus');
  const results = $('sortResults');
  const actions = $('sortActions');
  const decision = $('trashDecision');
  let canTrash, recommendations, totals, recommendationCount;
  function hideDecision() {
    decision.hidden = true;
    $('moreRecommendations').onclick = null;
    $('recommendationList').replaceChildren();
  }
  function reset(permissions = canTrash) {
    canTrash = permissions;
    recommendations = [];
    recommendationCount = 0;
    totals = new Map();
    status.textContent = '';
    results.replaceChildren();
    hideDecision();
    $('sortSenders').hidden = true;
    $('sortSendersList').replaceChildren();
  }

  const verifiedCount = () => [...totals.values()].reduce((sum, count) => sum + count.verified, 0);
  function showCounts() {
    results.replaceChildren();
    for (const group of [...groups, 'personal']) {
      const total = totals.get(group) || { verified: 0, archived: 0 };
      const term = document.createElement('dt');
      const count = document.createElement('dd');
      term.textContent = names[group];
      count.textContent = group === 'personal' ? 'Manual folder' : format(total.verified) +
        (total.verified && total.archived !== total.verified ? ' · ' + format(total.verified - total.archived) + ' kept in Inbox' : '');
      results.append(term, count);
    }
  }
  function showSenders() {
    const senders = new Map();
    for (const { rows } of recommendations) {
      for (const row of rows) {
        if (!row.sender || !/^[^@\s]+@[^@\s]+$/.test(row.sender)) continue;
        const count = senders.get(row.sender);
        if (count) count.total++;
        else senders.set(row.sender, { total: 1, id: row.id });
      }
    }
    const list = $('sortSendersList');
    list.replaceChildren();
    for (const [sender, { total, id }] of [...senders].sort((a, b) => b[1].total - a[1].total)) {
      if (total < 2 || !/^[A-Za-z0-9_+=-]{1,1024}$/.test(id)) continue;
      const row = document.createElement('li');
      const link = document.createElement('a');
      link.href = 'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(id);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Opt out in Gmail';
      row.append(sender + ' · ' + format(total) + ' recommendations · ', link);
      list.append(row);
    }
    $('sortSenders').hidden = !list.children.length;
  }
  function showDecision() {
    if (!recommendationCount) return;
    decision.hidden = false;
    $('reviewDetails').open = false;
    const list = $('recommendationList');
    list.replaceChildren();
    const rows = recommendations.flatMap(batch => batch.rows);
    const more = $('moreRecommendations');
    more.onclick = () => {
      const start = list.childElementCount;
      for (const row of rows.slice(start, start + 25)) {
        const item = document.createElement('li');
        item.textContent = row.subject + ' · ' + row.sender;
        list.append(item);
      }
      more.hidden = list.childElementCount >= rows.length;
    };
    more.onclick();
    $('trashQuestion').textContent = canTrash
      ? 'Move the ' + format(recommendationCount) + ' recommended messages from this sort to Gmail Trash?'
      : 'Recommendations are saved in Gmail. Enable Gmail Trash in Gmail connection settings to delete them in a future sort.';
    $('confirmSortTrash').hidden = $('declineSortTrash').hidden = !canTrash;
  }
  function stopButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Stop';
    let stopped = false;
    button.onclick = () => { stopped = true; button.textContent = 'Stopping…'; };
    actions.append(button);
    return { stopped: () => stopped, remove: () => button.remove() };
  }

  $('sortInbox').onclick = task(async () => {
    reset();
    const stop = stopButton();
    let skipped = 0, writing = false;
    try {
      const plan = await scanInbox(request, (label, count) => {
        status.textContent = 'Reading Inbox for ' + label + ' · ' + format(count) + ' matches so far.';
      }, stop.stopped, names);
      if (!plan) { status.textContent = 'Stopped before filing. Inbox is unchanged.'; return; }
      for (const batch of plan.batches) {
        if (stop.stopped()) break;
        writing = true;
        status.textContent = 'Filing into ' + names[batch.group] + ' · ' + format(verifiedCount()) + ' verified in Gmail.';
        const result = await request('cleanup-move', batch);
        if (result.verified + result.skipped + result.uncertain !== batch.ids.length) throw new Error('Gmail returned an incomplete result.');
        const total = totals.get(batch.group) || { verified: 0, archived: 0 };
        total.verified += result.verified;
        total.archived += result.archived;
        totals.set(batch.group, total);
        skipped += result.skipped;
        if (result.recommendations?.length > 0 && result.deleteTicket) {
          recommendations.push({ rows: result.recommendations, ticket: result.deleteTicket });
          recommendationCount += result.recommendations.length;
        }
        if (result.uncertain) throw new Error(result.detail || 'Gmail could not verify every change.');
      }
      status.textContent = (stop.stopped() ? 'Stopped. ' : '') + format(verifiedCount()) + ' sorted and verified in Gmail.' +
        (skipped ? ' ' + format(skipped) + ' changed after reading and were left alone.' : '');
    } catch (error) {
      status.textContent = (writing ? format(verifiedCount()) + ' verified before stopping. ' : 'Inbox is unchanged. ') + error.message;
    } finally {
      showCounts(); showSenders(); showDecision();
      stop.remove();
    }
  });

  $('declineSortTrash').onclick = () => {
    hideDecision();
    status.textContent = 'Kept ' + format(recommendationCount) + ' recommendations under ' + names.review + '.';
    recommendations = [];
    recommendationCount = 0;
  };
  $('confirmSortTrash').onclick = task(async () => {
    if (!canTrash || !recommendationCount || !recommendations.length) return;
    hideDecision();
    const stop = stopButton();
    let trashed = 0, skipped = 0;
    try {
      for (const batch of recommendations) {
        for (let i = 0; i < batch.rows.length && !stop.stopped(); i += 5) {
          status.textContent = 'Moving reviewed recommendations to Trash.';
          const ids = batch.rows.slice(i, i + 5).map(row => row.id);
          const result = await request('cleanup-delete', { group: 'review', ticket: batch.ticket, ids });
          if (result.verified + result.skipped + result.uncertain !== ids.length) throw new Error('Gmail returned an incomplete result.');
          trashed += result.verified;
          skipped += result.skipped;
          if (result.uncertain) throw new Error('Gmail could not verify every move. Check Trash before retrying.');
        }
        if (stop.stopped()) break;
      }
      status.textContent = (stop.stopped() ? 'Stopped. ' : '') + format(trashed) + ' moved to Trash and verified in Gmail.' +
        (skipped ? ' ' + format(skipped) + ' changed and were left alone.' : '');
    } catch (error) {
      status.textContent = format(trashed) + ' Trash moves verified before stopping. ' + error.message;
    } finally {
      recommendations = [];
      recommendationCount = 0;
      stop.remove();
    }
  });
  return reset;
}
