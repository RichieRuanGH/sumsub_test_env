'use strict';
const svc = require('../src/services/counterparty-confirm-service');

describe('token', () => {
  test('generateToken: hash matches, tokens are unique and not guessable-short', () => {
    const a = svc.generateToken(); const b = svc.generateToken();
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThanOrEqual(40);
    expect(a.tokenHash).toBe(svc.hashToken(a.token));
    expect(a.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.tokenHash).not.toContain(a.token);
  });
});

describe('validateSubmission', () => {
  const ok = { counterpartyType: 'individual', firstName: ' Jack ', lastName: 'Posek', clientNotifyEmail: ' a@b.com ' };
  test('individual: trims and keeps only identity fields', () => {
    const r = svc.validateSubmission({ ...ok, fullName: 'ignored', evil: 'x', status: 'active' });
    expect(r).toEqual({ counterpartyType: 'individual', counterpartyInfo: { firstName: 'Jack', lastName: 'Posek' }, ceoInfo: null, vaspInternalId: null, externalUserId: null, clientNotifyEmail: 'a@b.com' });
  });
  test('company: needs full name, keeps English name', () => {
    const r = svc.validateSubmission({ counterpartyType: 'company', fullName: 'Kang Ltd', fullNameEn: 'Kang', clientNotifyEmail: 'a@b.com' });
    expect(r.counterpartyInfo).toEqual({ fullName: 'Kang Ltd', fullNameEn: 'Kang' });
  });
  test('rejects missing email / bad email / missing identity', () => {
    expect(() => svc.validateSubmission({ ...ok, clientNotifyEmail: '' })).toThrow(svc.ConfirmValidationError);
    expect(() => svc.validateSubmission({ ...ok, clientNotifyEmail: 'nope' })).toThrow(/valid email/);
    expect(() => svc.validateSubmission({ ...ok, lastName: '' })).toThrow(/first name and last name/);
    expect(() => svc.validateSubmission({ counterpartyType: 'company', fullName: '  ', clientNotifyEmail: 'a@b.com' })).toThrow(/company full name/);
  });
  test('rejects over-long values', () => {
    expect(() => svc.validateSubmission({ ...ok, firstName: 'x'.repeat(256) })).toThrow(/too long/);
  });
  test('unknown type falls back to individual (cannot smuggle other values)', () => {
    expect(svc.validateSubmission({ ...ok, counterpartyType: 'bank' }).counterpartyType).toBe('individual');
  });
});

describe('validateSubmission: extended fields', () => {
  const co = { counterpartyType: 'company', fullName: 'Kang Ltd', clientNotifyEmail: 'a@b.com' };
  test('CEO: both names -> directory-shaped ceoInfo (English defaults to original, nameType fixed)', () => {
    const r = svc.validateSubmission({ ...co, ceoFirstName: 'Jack', ceoLastName: 'Posek', nameType: 'evil' });
    expect(r.ceoInfo).toEqual({ firstName: 'Jack', firstNameEn: 'Jack', lastName: 'Posek', lastNameEn: 'Posek', nameType: 'birthName' });
  });
  test('CEO: one name only is rejected; none is fine', () => {
    expect(() => svc.validateSubmission({ ...co, ceoFirstName: 'Jack' })).toThrow(/both the CEO/);
    expect(svc.validateSubmission(co).ceoInfo).toBeNull();
  });
  test('CEO is ignored for an individual', () => {
    const r = svc.validateSubmission({ counterpartyType: 'individual', firstName: 'A', lastName: 'B', ceoFirstName: 'X', ceoLastName: 'Y', clientNotifyEmail: 'a@b.com' });
    expect(r.ceoInfo).toBeNull();
  });
  test('VASP id and externalUserId are trimmed, optional and length-limited', () => {
    const r = svc.validateSubmission({ ...co, vaspInternalId: ' 645a ', externalUserId: ' u1 ' });
    expect(r.vaspInternalId).toBe('645a');
    expect(r.externalUserId).toBe('u1');
    expect(() => svc.validateSubmission({ ...co, vaspInternalId: 'x'.repeat(65) })).toThrow(/VASP/);
  });
  test('internal fields smuggled into the body are not returned', () => {
    const r = svc.validateSubmission({ ...co, status: 'pending', notes: 'x', fireblocksWorkspaceId: 'ws', walletAddress: '0xEVIL' });
    expect(Object.keys(r).sort()).toEqual(['ceoInfo', 'clientNotifyEmail', 'companyClientId', 'counterpartyInfo', 'counterpartyType', 'externalUserId', 'vaspInternalId']);
  });
});

describe('validateSubmission: companyClientId', () => {
  const base = { counterpartyType: 'company', fullName: 'K', clientNotifyEmail: 'a@b.com' };
  test('omitted -> undefined (leave the link as is)', () => {
    expect(svc.validateSubmission(base).companyClientId).toBeUndefined();
  });
  test('empty / null -> null (unlink)', () => {
    expect(svc.validateSubmission({ ...base, companyClientId: '' }).companyClientId).toBeNull();
    expect(svc.validateSubmission({ ...base, companyClientId: null }).companyClientId).toBeNull();
  });
  test('numeric string or number -> integer', () => {
    expect(svc.validateSubmission({ ...base, companyClientId: '4' }).companyClientId).toBe(4);
    expect(svc.validateSubmission({ ...base, companyClientId: 12 }).companyClientId).toBe(12);
  });
  test('garbage is rejected', () => {
    for (const bad of ['abc', '-1', '0', '1; DROP TABLE x', '1.5', '99999999999', {}, []]) {
      expect(() => svc.validateSubmission({ ...base, companyClientId: bad })).toThrow(/valid company client/);
    }
  });
});

describe('pickDefaultClientId', () => {
  const opts = [{ id: 4, name: 'A' }, { id: 5, name: 'B' }];
  test('existing link wins when selectable', () => expect(svc.pickDefaultClientId({ company_client_id: 5 }, opts)).toBe(5));
  test('existing link not in options is ignored', () => expect(svc.pickDefaultClientId({ company_client_id: 9 }, opts)).toBe(''));
  test('single option is preselected', () => expect(svc.pickDefaultClientId({ company_client_id: null }, [opts[0]])).toBe(4));
  test('several options and no link -> operator must choose', () => expect(svc.pickDefaultClientId({ company_client_id: null }, opts)).toBe(''));
  test('no options -> empty', () => expect(svc.pickDefaultClientId({ company_client_id: null }, [])).toBe(''));
});

describe('conflict helpers', () => {
  const dirSvc = require('../src/services/counterparty-directory-service');
  const wl = require('../src/services/fireblocks-whitelist-address-service');

  test('resolveDecision: required during a conflict, ignored otherwise', () => {
    expect(svc.resolveDecision({ decision: 'overwrite' }, true)).toBe('overwrite');
    expect(svc.resolveDecision({ decision: 'keep' }, true)).toBe('keep');
    expect(() => svc.resolveDecision({}, true)).toThrow(/choose whether/);
    expect(() => svc.resolveDecision({ decision: 'merge' }, true)).toThrow(svc.ConfirmValidationError);
    expect(svc.resolveDecision({ decision: 'overwrite' }, false)).toBeNull();
  });

  test('buildConflictView: identity and contact only, no internals', () => {
    const v = svc.buildConflictView({
      id: 9, wallet_address: '0x1', counterparty_type: 'company', counterparty_info: { fullName: 'Old Co' },
      client_notify_email: 'o@x.com', company_client_id: 3, notes: 'internal', applicant_id: 'SECRET', client_id: 'TENANT', fireblocks_workspace_id: 'ws',
    });
    expect(v.identity).toBe('Old Co');
    expect(v.clientNotifyEmail).toBe('o@x.com');
    expect(JSON.stringify(v)).not.toMatch(/SECRET|TENANT|internal|"ws"|0x1/);
  });

  test('pickConfirmClientId: only clients of the event\'s own workspace', () => {
    const pick = wl.pickConfirmClientId;
    expect(pick({ candidates: [{ id: 12 }], resultClientId: 4 })).toBe(12);            // already-bound client belongs to another workspace
    expect(pick({ candidates: [{ id: 4 }, { id: 12 }], resultClientId: 12 })).toBe(12); // result client is in this workspace
    expect(pick({ candidates: [{ id: 4 }], resultClientId: 4 })).toBe(4);
    expect(pick({ candidates: [{ id: 4 }, { id: 12 }], resultClientId: 99, entryClientId: 12 })).toBe(12); // several, falls to the entry's own link
    expect(pick({ candidates: [{ id: 4 }, { id: 12 }], resultClientId: 99 })).toBeNull();               // ambiguous -> ops only
    expect(pick({ candidates: [], resultClientId: 4 })).toBeNull();                      // workspace has no client: never borrow another's
  });
});

describe('decideConfirmDeliveries', () => {
  const client = { id: 7, notify_email: 'n@x.com', whitelist_notify_email: 'c@x.com', company_info: { companyName: 'Acme' } };
  test('client email + ops copy', () => {
    const d = svc.decideConfirmDeliveries({ client, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(d.map(x => x.toEmail)).toEqual(['c@x.com', 'ops@us.com']);
    expect(d[0].noticeText).toBeUndefined();
    expect(d[1].noticeText).toMatch(/c@x\.com/);
    expect(d[0].toName).toBe('Acme');
  });
  test('same address -> sent once', () => {
    expect(svc.decideConfirmDeliveries({ client, opsEmail: 'C@x.com', walletAddress: '0x1' })).toHaveLength(1);
  });
  test('no linked client -> ops only with ACTION NEEDED', () => {
    const d = svc.decideConfirmDeliveries({ client: null, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(d).toHaveLength(1);
    expect(d[0].noticeText).toMatch(/ACTION NEEDED.*not linked to any company client.*NOT sent/);
  });
  test('client without whitelist management email -> ops only, says so', () => {
    const d = svc.decideConfirmDeliveries({ client: { ...client, whitelist_notify_email: null }, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(d).toHaveLength(1);
    expect(d[0].toEmail).toBe('ops@us.com');
    expect(d[0].noticeText).toMatch(/no whitelist management email configured/);
  });
  test('notify_email is never used, even when the whitelist management email is empty (no fallback)', () => {
    const d = svc.decideConfirmDeliveries({ client: { ...client, whitelist_notify_email: '' }, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(d.map(x => x.toEmail)).toEqual(['ops@us.com']);
    expect(d.map(x => x.toEmail)).not.toContain('n@x.com');
  });
  test('several whitelist management emails stay in one ;-separated recipient string', () => {
    const d = svc.decideConfirmDeliveries({ client: { ...client, whitelist_notify_email: 'a@x.com;b@x.com' }, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(d[0].toEmail).toBe('a@x.com;b@x.com');
    expect(d[1].noticeText).toMatch(/a@x\.com;b@x\.com/);
  });
  test("kind='result' banners say \"result notification\" and recipients are the whitelist management email + ops copy", () => {
    const d = svc.decideConfirmDeliveries({ client, opsEmail: 'ops@us.com', walletAddress: '0x1', kind: 'result' });
    expect(d.map(x => x.toEmail)).toEqual(['c@x.com', 'ops@us.com']);
    expect(d[1].noticeText).toMatch(/this result notification was also sent/);
    const e = svc.decideConfirmDeliveries({ client: { ...client, whitelist_notify_email: null }, opsEmail: 'ops@us.com', walletAddress: '0x1', kind: 'result' });
    expect(e).toHaveLength(1);
    expect(e[0].noticeText).toMatch(/ACTION NEEDED.*The result notification for wallet 0x1 was NOT sent/);
  });
  test('nobody -> empty', () => {
    expect(svc.decideConfirmDeliveries({ client: null, opsEmail: '', walletAddress: '0x1' })).toEqual([]);
  });
});

describe('buildPublicView', () => {
  test('exposes whitelisted fields only', () => {
    const v = svc.buildPublicView({
      id: 9, wallet_address: '0x1', label: 'L', currency_code: 'ETH', crypto_chain: 'ETH', counterparty_type: 'company',
      counterparty_info: { fullName: 'K' }, client_notify_email: null, ceo_info: { firstName: 'Jack', lastName: 'P' }, vasp_internal_id: 'v1', external_user_id: 'u1',
      applicant_id: 'SECRET', client_id: 'TENANT', wallet_id: 'W', company_client_id: 3, notes: 'internal', env: 'production',
    });
    expect(Object.keys(v).sort()).toEqual(['ceoFirstName', 'ceoFirstNameEn', 'ceoLastName', 'ceoLastNameEn', 'clientNotifyEmail', 'counterpartyType', 'currencyCode', 'cryptoChain', 'externalUserId', 'firstName', 'firstNameEn', 'fullName', 'fullNameEn', 'lastName', 'lastNameEn', 'vaspInternalId', 'walletAddress', 'walletName'].sort());
    expect(JSON.stringify(v)).not.toMatch(/SECRET|TENANT|internal|production/);
  });
});

describe('describeWalletId (which Fireblocks wallet the client is asked to clean up)', () => {
  test('splits type and bare id', () => {
    expect(svc.describeWalletId('EXTERNAL_WALLET:abc-123')).toEqual({ walletType: 'External wallet', walletId: 'abc-123' });
    expect(svc.describeWalletId('INTERNAL_WALLET:xyz')).toEqual({ walletType: 'Internal wallet', walletId: 'xyz' });
  });
  test('missing / unprefixed ids degrade gracefully', () => {
    expect(svc.describeWalletId(null)).toEqual({ walletType: null, walletId: null });
    expect(svc.describeWalletId('plain')).toEqual({ walletType: null, walletId: 'plain' });
  });
});

describe('pickReplacementClientId ("use the latest": which company client the new entry ends up linked to)', () => {
  test('an explicit pick in the form wins, including "none" (null)', () => {
    expect(svc.pickReplacementClientId({ companyClientId: 9 }, { company_client_id: 3 }, { company_client_id: 4 })).toBe(9);
    expect(svc.pickReplacementClientId({ companyClientId: null }, { company_client_id: 3 }, { company_client_id: 4 })).toBeNull();
  });
  test('form untouched: keep the new entry own link, otherwise inherit the old entry link', () => {
    expect(svc.pickReplacementClientId({}, { company_client_id: 3 }, { company_client_id: 4 })).toBeUndefined();
    expect(svc.pickReplacementClientId({}, { company_client_id: null }, { company_client_id: 4 })).toBe(4);
  });
  test('nothing to inherit: leave unchanged', () => {
    expect(svc.pickReplacementClientId({}, { company_client_id: null }, { company_client_id: null })).toBeUndefined();
  });
});
