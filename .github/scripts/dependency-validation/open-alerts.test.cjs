const assert = require('node:assert/strict');
const test = require('node:test');
const { checkOpenAlerts } = require('./open-alerts.cjs');

const missing = { status: '404', message: 'no analysis found' };
const check = (status, body, native) => checkOpenAlerts(Response.json(body, { status }), native);

test('only a verified local comparison can cover a missing GitHub PR analysis', async () => {
  assert.match(await check(404, missing, 'absent'), /Lokal CodeQL/);
  await assert.rejects(check(404, missing, 'success'), /HTTP 404/);
  await assert.rejects(check(404, { ...missing, message: 'Not Found' }, 'absent'), /HTTP 404/);
  await assert.rejects(check(404, { message: missing.message }, 'absent'), /HTTP 404/);
  await assert.rejects(check(403, missing, 'absent'), /HTTP 403/);
  await assert.rejects(check(503, missing, 'absent'), /HTTP 503/);
  await assert.rejects(checkOpenAlerts(new Response('Not Found', { status: 404 }), 'absent'));
});

test('both analysis paths require zero open alerts when GitHub returns results', async () => {
  for (const native of ['absent', 'success']) {
    assert.match(await check(200, [], native), /ingen åpne/);
    await assert.rejects(check(200, [{ number: 1 }], native), /finnes åpne/);
    await assert.rejects(check(200, {}, native), /Uventet/);
  }
});
