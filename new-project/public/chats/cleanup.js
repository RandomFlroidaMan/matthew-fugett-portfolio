// Scan before changing the inbox. Mutating message labels during Gmail
// pagination can cause the next page to skip messages.
const buckets = {
  check: { title: 'Needs attention', detail: 'Add the Check First label in Gmail and keep these in Inbox.' },
  trash: { title: 'Old promotions', detail: 'Move selected messages to Gmail Trash. Gmail deletes them after 30 days.' }
};
const groups = Object.keys(buckets);
const format = n => n.toLocaleString('en-US');

export async function scanInbox(request, progress, cancelled) {
  const matches = new Map();
  const batches = [];
  let link;
  for (const group of groups) {
    const seen = new Set();
    let pageToken;
    do {
      if (cancelled()) return;
      progress(group, matches.size);
      const page = await request('cleanup-scan', { group, pageToken });
      if (cancelled()) return;
      if (!page.link || (link && page.link !== link)) throw new Error('Gmail connection changed. Preview again.');
      link = page.link;
      const ids = [];
      for (const row of page.matches) {
        if (matches.has(row.id)) continue;
        matches.set(row.id, { ...row, group });
        ids.push(row.id);
      }
      if (ids.length) batches.push({ group, ids, ticket: page.ticket });
      pageToken = page.next;
      if (pageToken && seen.has(pageToken)) throw new Error('Gmail repeated a page. Preview again.');
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
  }
  return { matches, batches };
}

export function setupCleanup(request, task) {
  const $ = id => document.getElementById(id);
  const status = $('sortStatus');
  const results = $('sortResults');
  const apply = $('applySort');
  let preview, canTrash;
  const selected = new Map();
  const excluded = new Set();
  function reset(permissions = canTrash) {
    canTrash = permissions;
    preview = undefined;
    selected.clear();
    excluded.clear();
    results.replaceChildren();
    status.textContent = '';
    apply.hidden = true;
    $('sortTrashNotice').hidden = true;
  }
  function choices() {
    return [...(preview?.matches.values() || [])].filter(row => selected.get(row.group) && !excluded.has(row.id));
  }
  function update() {
    const rows = choices();
    const trash = rows.filter(row => row.group === 'trash').length;
    const check = rows.length - trash;
    apply.hidden = !rows.length;
    apply.textContent = [check && 'Label ' + format(check) + ' for review', trash && 'move ' + format(trash) + ' to Trash']
      .filter(Boolean).join(' and ').replace(/^move/, 'Move') || 'Apply selected changes';
    $('sortTrashNotice').hidden = !trash;
  }
  function show(plan) {
    preview = plan;
    for (const group of groups) {
      const rows = [...plan.matches.values()].filter(row => row.group === group);
      const card = document.createElement('div');
      const title = document.createElement('label');
      const pick = document.createElement('input');
      pick.type = 'checkbox';
      pick.checked = group === 'check' && rows.length > 0;
      pick.disabled = !rows.length || (group === 'trash' && !canTrash);
      selected.set(group, pick.checked);
      pick.onchange = () => { selected.set(group, pick.checked); update(); };
      title.append(pick, buckets[group].title + ' · ' + format(rows.length));
      card.append(title);
      const detail = document.createElement('small');
      detail.textContent = buckets[group].detail + (group === 'trash' && !canTrash ? ' Enable Gmail Trash in Gmail connection settings to apply.' : '');
      card.append(detail);
      if (rows.length) {
        const review = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Review messages';
        const list = document.createElement('ul');
        const more = document.createElement('button');
        more.type = 'button';
        more.textContent = 'Show next 25';
        let offset = 0;
        function appendRows() {
          for (const row of rows.slice(offset, offset + 25)) {
            const item = document.createElement('li');
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !excluded.has(row.id);
            box.disabled = pick.disabled;
            box.onchange = () => { if (box.checked) excluded.delete(row.id); else excluded.add(row.id); update(); };
            label.append(box, row.subject + ' · ' + row.from);
            item.append(label);
            list.append(item);
          }
          offset += 25;
          more.hidden = offset >= rows.length;
        }
        more.onclick = appendRows;
        appendRows();
        review.append(summary, list, more);
        card.append(review);
      }
      results.append(card);
    }
    apply.hidden = !plan.matches.size;
    update();
  }

  function run(perform) {
    return task(async () => {
      const saved = preview;
      const toApply = new Set(choices().map(row => row.id));
      if (perform && (!saved || !toApply.size)) return;
      reset();
      const stop = document.createElement('button');
      let stopped = false, writing = false, skipped = 0;
      const totals = { check: 0, trash: 0 };
      const receipt = () => format(totals.check) + ' labeled Check First · ' +
        format(totals.trash) + ' moved to Trash · ' + format(skipped) + ' changed since preview and left alone.';
      stop.type = 'button';
      stop.textContent = 'Stop';
      stop.onclick = () => { stopped = true; stop.textContent = 'Stopping…'; };
      $('sortActions').append(stop);
      try {
        if (!perform) {
          const plan = await scanInbox(request, (group, count) => {
            status.textContent = 'Checking ' + buckets[group].title.toLowerCase() + ' · ' + format(count) + ' matches so far.';
          }, () => stopped);
          status.textContent = !plan ? 'Preview stopped.' : plan.matches.size
            ? 'Preview ready. Review the matches and choose what to apply. Your inbox is unchanged.'
            : 'No confident matches. Your inbox is unchanged.';
          if (plan) show(plan);
          return;
        }
        for (const batch of saved.batches) {
          const ids = batch.ids.filter(id => toApply.has(id));
          const size = batch.group === 'trash' ? 5 : 25;
          for (let i = 0; i < ids.length && !stopped; i += size) {
            writing = true;
            status.textContent = 'Applying changes in Gmail. ' + receipt();
            const chunk = ids.slice(i, i + size);
            const result = await request('cleanup-move', { ...batch, ids: chunk });
            if (result.verified + result.skipped + result.uncertain !== chunk.length) throw new Error('Gmail returned an incomplete receipt.');
            totals[batch.group] += result.verified;
            skipped += result.skipped;
            if (result.uncertain) throw new Error('Gmail could not verify ' + format(result.uncertain) + ' message changes.');
          }
          if (stopped) break;
        }
        status.textContent = (stopped ? 'Stopped. ' : 'Verified in Gmail. ') + receipt();
      } catch (error) {
        status.textContent = writing ? receipt() + ' Stopped. ' + error.message +
          ' Check Gmail before trying again.' : 'Your inbox is unchanged. ' + error.message;
      } finally { stop.remove(); }
    });
  }
  $('previewSort').onclick = run(false);
  apply.onclick = run(true);
  return reset;
}
