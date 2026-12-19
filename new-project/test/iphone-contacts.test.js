import test from 'node:test';
import assert from 'node:assert/strict';
import { iphoneContacts, parseIphoneVCard, searchIphoneContacts } from '../lib/iphone-contacts.js';

const vcard = (...lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD'].join('\r\n');
test('Apple exports keep only contact names, emails and phones and support folded values', () => {
  const rows = parseIphoneVCard('\ufeff' + vcard('FN:Ana María Montoya-',
    ' Rivera', 'item1.EMAIL;type=INTERNET:Ana@Example.org', 'item2.TEL;type=CELL:+1 (202) 555-0109',
    'NOTE:Private note', 'PHOTO;ENCODING=b:pretendphoto') + '\n' +
    vcard('N:Rodríguez;Isabel;;;','TEL;VALUE=uri:tel:+12025550108;ext=4'));
  assert.deepEqual(rows, [
    {name:'Ana María Montoya-Rivera',emails:['ana@example.org'],phones:['+1 (202) 555-0109']},
    {name:'Isabel Rodríguez',emails:[],phones:['+12025550108;ext=4']}
  ]);
  assert.throws(() => parseIphoneVCard(vcard('FN:Person','NOTE:no details')), /no named contacts/);
});

function fixture() {
  const data = new Map();
  const store = {
    async get(key) { return data.get(key) || {}; },
    async put(key, value, revision) {
      assert.equal(data.get(key)?.revision, revision);
      assert(Buffer.byteLength(JSON.stringify(value)) < 9500);
      data.set(key, {data:value, revision:(revision || 0) + 1});
    },
    async remove(key) { data.delete(key); }
  };
  return {store,data};
}

test('large iPhone imports are partitioned, searchable, replaceable and removable', async () => {
  const { store, data } = fixture();
  const cards = Array.from({length:851}, (_, i) => vcard('FN:Fixture Contact ' + i,
    'EMAIL:fixture' + i + '@example.org', 'TEL:+1202555' + String(1100+i))).join('\n');
  assert.equal((await iphoneContacts({action:'iphone-contacts-import',vcard:cards},store)).count, 851);
  assert(data.size > 2);
  assert.equal((await searchIphoneContacts(store,'Fixture Contact 850')).rows[0].emails[0],'fixture850@example.org');
  assert.equal((await iphoneContacts({action:'iphone-contacts-import',vcard:vcard('FN:Alex','TEL:2025550177')},store)).count,1);
  assert.equal(data.size,2);
  assert.equal((await searchIphoneContacts(store,'fixture850')).rows.length,0);
  assert.equal((await searchIphoneContacts(store,'0177')).rows[0].name,'Alex');
  assert.equal((await iphoneContacts({action:'iphone-contacts-remove'},store)).count,0);
  assert.deepEqual([...data.keys()],['iphone_contacts']);
  assert.deepEqual(await searchIphoneContacts(store,'Alex'),{ configured:false, rows:[] });
});
