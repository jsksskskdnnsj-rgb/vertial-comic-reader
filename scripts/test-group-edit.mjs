import test from 'node:test';
import assert from 'node:assert/strict';
import { eachAlone, moveIndex, pathsToSplit, removePlan, splitPlan } from '../src/group-edit.js';

test('unchecked review rows are the ones split out of the set', () => {
  const members = [
    { path: 'a', keep: true },
    { path: 'b', keep: false },
    { path: 'c' },
    { path: '', keep: false },
  ];
  assert.deepEqual(pathsToSplit(members), ['b']);
  assert.deepEqual(pathsToSplit(members.map((m) => ({ ...m, keep: true }))), []);
});

test('reorder and removal plans keep a volume in the group', () => {
  const parts = [
    { key: 'a', paths: ['A'] },
    { key: 'b', paths: ['B'] },
    { key: 'c', paths: ['C'] },
  ];
  assert.deepEqual(moveIndex(parts, 2, 0).map((p) => p.key), ['c', 'a', 'b']);
  assert.deepEqual(moveIndex(parts, 0, 0), parts);
  const removed = removePlan(parts, ['b']);
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.stay.map((p) => p.key), ['a', 'c']);
  assert.equal(removePlan(parts, ['a', 'b', 'c']).ok, false);
  const split = splitPlan(parts, ['a']);
  assert.deepEqual(split.groups, [['a'], ['b', 'c']]);
  assert.equal(splitPlan(parts, []).ok, false);
  assert.equal(eachAlone(parts).groups.length, 3);
  assert.equal(eachAlone([parts[0]]).ok, false);
});
