import test from 'node:test';
import assert from 'node:assert/strict';
import { displayCell, createSubmission, workspaceCsv } from '../public/workspace-cells.js';

test('CSV preserves empty cells, zero and false instead of rendering placeholders',()=>{
  assert.equal(workspaceCsv(['A','B','C'],[ ['',0,false] ]),'"A";"B";"C"\r\n"";"0";"false"');
  assert.match(workspaceCsv(['A'],[['=formula']]),/\x27=formula/u);
});

test('displayCell renders placeholders only for empty values', () => {
  for (const empty of [null, undefined, '', '   ', '\n\t']) {
    assert.equal(displayCell(empty), '—');
  }
  assert.equal(displayCell(0), '0');
  assert.equal(displayCell(false), 'false');
  assert.equal(displayCell(42), '42');
  assert.equal(displayCell('abc'), 'abc');
});

test('createSubmission dedupes in-flight/retry but not success or edits', () => {
  let n = 0;
  const makeId = () => `req-${++n}`;
  const sub = createSubmission(makeId);

  // Double begin while in-flight returns null; first request stands.
  const first = sub.begin({ a: 1 });
  assert.equal(first.requestId, 'req-1');
  assert.equal(first.a, 1);
  assert.equal(sub.begin({ a: 1 }), null);

  // Failed retry with the exact same payload reuses the same ID, no new ID drawn.
  sub.failed();
  const retry = sub.begin({ a: 1 });
  assert.equal(retry.requestId, 'req-1');
  assert.equal(n, 1);

  // Changed input after failure gets a fresh request ID.
  sub.failed();
  const edited = sub.begin({ a: 2 });
  assert.equal(edited.requestId, 'req-2');
  assert.equal(edited.a, 2);

  // After success, an identical save is a new independent submission.
  sub.finished();
  const fresh = sub.begin({ a: 2 });
  assert.equal(fresh.requestId, 'req-3');
  assert.equal(fresh.a, 2);
});
