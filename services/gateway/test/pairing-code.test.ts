import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { allowsTestSender, createGatewayApp } from '../src/index.js';

const path = '/internal/pairing-code';
const phone = '15550100101';
const secret = 'test-internal-token';
const discard = async () => {};

test('pairing requires an explicit valid token, an unlinked client, international digits, and is throttled', async () => {
  delete process.env.INTERNAL_API_TOKEN;
  const calls: unknown[] = [];
  let qr: string | null = 'synthetic-qr';
  const app = createGatewayApp(() => qr, discard, { requestPairingCode: async (...args: unknown[]) => {
    calls.push(args);
    return 'ABCD-1234';
  }});
  const post = (token?: string, number = phone) => {
    const r = request(app).post(path).send({phone: number});
    return token ? r.set('x-internal-token', token) : r;
  };
  await post().expect(503);
  process.env.INTERNAL_API_TOKEN = secret;
  try {
    await post('incorrect').expect(401);
    await post(secret, '+' + phone).expect(400);
    qr = null;
    await post(secret).expect(409);
    qr = 'synthetic-qr';
    await post(secret).expect('Cache-Control', 'no-store').expect(200, {code: 'ABCD-1234'});
    await post(secret).expect(429);
    assert.deepEqual(calls, [[phone, false]]);
  } finally { delete process.env.INTERNAL_API_TOKEN; }
});

test('test transport blocks other senders, unresolved LIDs, QR and proactive routes', async () => {
  assert.equal(allowsTestSender(phone + '@c.us', phone), true);
  for (const from of [phone + '@lid', '15550100102@c.us', phone + '@g.us', phone + '@c.us.example']) {
    assert.equal(allowsTestSender(from, phone), false);
  }
  assert.equal(allowsTestSender(phone + '@c.us', ''), false);
  assert.equal(allowsTestSender('11111111111@lid', phone, '11111111111@lid'), true);
  assert.equal(allowsTestSender('11111111112@lid', phone, '11111111111@lid'), false);
  assert.equal(allowsTestSender('11111111111@lid', '', '11111111111@lid'), false);
  process.env.WA_TEST_ALLOW_ONLY = phone;
  process.env.INTERNAL_API_TOKEN = secret;
  try {
    const app = createGatewayApp(() => 'synthetic-qr', async () => assert.fail('would send'));
    await request(app).get('/qr.json').set('x-internal-token', secret).expect(404);
    await request(app).post('/internal/send').set('x-internal-token', secret).send({phone, text:'test'}).expect(403);
    await request(app).post('/webhook').send({}).expect(403);
  } finally { delete process.env.WA_TEST_ALLOW_ONLY; delete process.env.INTERNAL_API_TOKEN; }
});

test('gateway never looks up or sends to an arbitrary registered number', async () => {
  process.env.INTERNAL_API_TOKEN = secret;
  process.env.GATEWAY_CLINIC_ID = '1';
  const app = createGatewayApp(() => null, async () => assert.fail('would send'), {
    info: {wid: {_serialized:'fixture@c.us'}},
    getNumberId: async () => assert.fail('registration lookup does not establish prior inbound'),
  });
  try {
    await request(app).post('/internal/send').set('x-internal-token',secret)
      .send({clinicId:1, phone:'+'+phone,text:'synthetic reminder'}).expect(403,{error:'no_prior_inbound'});
  } finally { delete process.env.INTERNAL_API_TOKEN; delete process.env.GATEWAY_CLINIC_ID; }
});
