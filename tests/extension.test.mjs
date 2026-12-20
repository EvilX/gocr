import { it } from 'node:test';
import assert from 'node:assert/strict';

it('extension.js and prefs.js load without side effects', async () => {
    assert.equal(typeof (await import('../extension.js')).default, 'function');
    assert.equal(typeof (await import('../prefs.js')).default, 'function');
});
