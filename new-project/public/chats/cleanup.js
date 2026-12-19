// Finish all pagination before changing INBOX. Removing messages while
// following Gmail page tokens can skip the rest of a large mailbox.
const groups = ['bills', 'review', 'check'];
const format = n => n.toLocaleString('en-US');

export async function scanInbox(request, age, progress, cancelled, previous) {
  const matches = new Map();
  const batches = [];
  let link = previous?.link;
  for (const group of groups) {
    const seen = new Set();
    let pageToken;
    do {
      if (cancelled()) return;
      progress(group, matches.size);
      const result = await request('cleanup-scan', { group, age, pageToken });
      if (cancelled()) return;
      if (!result.link || (link && result.link !== link)) throw new Error('Gmail connection changed. Preview again.');
      link = result.link;
      for (const page of result.pages) {
        const ids = [];
        for (const id of page.ids) {
          if (matches.has(id)) continue;
          matches.set(id, group);
          if (!previous || previous.matches.get(id) === group) ids.push(id);
        }
        if (ids.length) batches.push({ group, ids, ticket: page.ticket });
      }
      pageToken = result.next;
      if (pageToken && seen.has(pageToken)) throw new Error('Gmail repeated a page. Preview again.');
      seen.add(pageToken);
    } while (pageToken);
  }
  return { link, matches, batches };
}

export function setupCleanup(request, task, labels) {
  const $ = id => document.getElementById(id);
  const status = $('sortStatus');
  const results = $('sortResults');
  const age = $('sortAge');
  let preview;
  function reset() {
    preview = undefined;
    results.replaceChildren();
    status.textContent = '';
    $('applySort').hidden = true;
  }
  age.onchange = reset;

  function run(apply) {
    return task(async () => {
      const saved = preview;
      const groupsSelected = new Set([...results.querySelectorAll('input:checked')].map(box => box.value));
      if (apply && (!saved || !groupsSelected.size)) {
        status.textContent = 'Choose at least one group to move.';
        return;
      }
      const days = Number(age.value);
      const target = apply ? [...saved.matches.values()].filter(group => groupsSelected.has(group)).length : 0;
      if (apply && !confirm('Move ' + format(target) + ' messages out of your Gmail inbox into ' +
          [...groupsSelected].map(g => labels[g]).join(', ') +
          '?\n\nAEGIS will recheck matches and skip any that changed groups. Nothing goes to Trash. Keep this tab open.')) return;
      reset();
      let stopped = false, accepted = 0, verified = 0, writing = false;
      const stop = document.createElement('button');
      stop.textContent = 'Stop';
      stop.onclick = () => { stopped = true; stop.textContent = 'Stopping after this batch…'; };
      $('sortActions').append(stop);
      const report = (group, count) => {
        status.textContent = (apply ? 'Rechecking ' : 'Scanning ') + labels[group] +
          ' · ' + format(count) + ' unique matches so far. Keep this tab open.';
      };
      const receipt = () => groups.map(g => labels[g] + ' ' + format(moved[g])).join(' · ');
      const moved = { bills: 0, review: 0, check: 0 };
      try {
        const plan = await scanInbox(request, days, report, () => stopped, apply ? saved : undefined);
        if (!plan) { status.textContent = 'Stopped. No mail moved.'; return; }
        if (apply) {
          for (const batch of plan.batches) {
            if (stopped) break;
            if (!groupsSelected.has(batch.group)) continue;
            status.textContent = 'Moving to ' + labels[batch.group] + ' · ' + format(accepted) +
              ' accepted by Gmail so far. Keep this tab open.';
            writing = true;
            $('gmail').querySelector('.letters').replaceChildren();
            $('fileResult').textContent = '';
            const result = await request('cleanup-move', batch);
            if (result.accepted !== batch.ids.length) throw new Error('Batch status unknown.');
            accepted += result.accepted;
            verified += result.verified || 0;
            moved[batch.group] += result.accepted;
          }
          status.textContent = (stopped ? 'Stopped. ' : 'Finished. ') + 'Gmail accepted moves for ' +
            format(accepted) + ' messages. Read back ' + format(verified) + ' samples in Gmail. ' + receipt() + '. ' + format(target - accepted) +
            ' skipped or left unprocessed. Nothing deleted.';
          return;
        }
        if (!plan.matches.size) { status.textContent = 'No eligible inbox messages. Nothing moved.'; return; }
        const rows = document.createDocumentFragment();
        for (const group of groups) {
          const ids = plan.batches.filter(b => b.group === group).flatMap(b => b.ids);
          const row = document.createElement('div');
          const title = document.createElement('label');
          if (ids.length) {
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = true;
            box.value = group;
            title.append(box);
          }
          title.append(labels[group] + ' · ' + format(ids.length));
          row.append(title);
          if (ids.length) {
            const { samples } = await request('cleanup-sample', { group, ids: ids.slice(0, 3) });
            if (stopped) { status.textContent = 'Stopped. No mail moved.'; return; }
            const list = document.createElement('ul');
            for (const sample of samples) {
              const item = document.createElement('li');
              item.textContent = (sample.subject || '(No subject)').slice(0, 110) + ' · ' +
                (sample.from || 'Unknown sender').slice(0, 75);
              list.append(item);
            }
            row.append(list);
          }
          rows.append(row);
        }
        preview = { matches: plan.matches, link: plan.link };
        results.append(rows);
        status.textContent = format(plan.matches.size) + ' messages matched. Nothing moved. Review the examples and uncheck any group to leave it in your inbox.';
        $('applySort').hidden = false;
      } catch (error) {
        status.textContent = writing ? 'Stopped. Gmail accepted ' + format(accepted) + ' before this batch. ' +
          receipt() + '. The last batch may have gone through. Check Gmail and preview again. ' + error.message :
          'No messages moved. ' + error.message;
      } finally { stop.remove(); }
    });
  }
  $('previewSort').onclick = run(false);
  $('applySort').onclick = run(true);
  return reset;
}
