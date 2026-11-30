import test from 'node:test';
import assert from 'node:assert/strict';
import { collapseChips, usageTone } from '../src/js/status-density.js';
const chips = [{ id: 'a', pct: 10, w: 50 }, { id: 'b', pct: 90, w: 50 }, { id: 'c', pct: 20, w: 50 }];
test('넘치지 않으면 접지 않는다', () => assert.deepEqual(collapseChips(chips, 0), []));
test('여유 있는 칩을 뒤에서부터 접는다', () => assert.deepEqual(collapseChips(chips, 40), ['c']));
test('급한 칩은 마지막에 접는다', () => { assert.deepEqual(collapseChips(chips, 90), ['c', 'a']); assert.deepEqual(collapseChips(chips, 140), ['c', 'a', 'b']); });
test('색 기준 60·80', () => assert.deepEqual([59, 60, 79, 80].map(usageTone), ['', 'warn', 'warn', 'err']));
