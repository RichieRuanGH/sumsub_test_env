'use strict';
const inb = require('../src/services/inbound-whitelist-service');
const confirmSvc = require('../src/services/counterparty-confirm-service');

describe('decideResumeAction', () => {
  const rec = (direction, reviewStatus, trStatus) => ({ data: { info: { direction } }, review: { reviewStatus }, travelRuleInfo: { status: trStatus } });
  test('inbound + onHold / awaitingUser -> remediate', () => {
    expect(inb.decideResumeAction(rec('in', 'onHold', 'notEnoughCounterpartyData'))).toMatchObject({ action: 'remediate', reviewStatus: 'onHold', travelRuleStatus: 'notEnoughCounterpartyData' });
    expect(inb.decideResumeAction(rec('in', 'awaitingUser', 'counterpartyVaspNotFound'))).toMatchObject({ action: 'remediate', reviewStatus: 'awaitingUser' });
  });
  test('finished / in-review states are left alone', () => {
    for (const rs of ['completed', 'pending', 'init', 'queued', undefined]) {
      expect(inb.decideResumeAction(rec('in', rs)).action).toBe('none');
    }
  });
  test('outbound or unknown direction is never touched', () => {
    expect(inb.decideResumeAction(rec('out', 'onHold')).action).toBe('none');
    expect(inb.decideResumeAction({}).action).toBe('none');
    expect(inb.decideResumeAction(null).action).toBe('none');
  });
});

describe('reminderDays', () => {
  const orig = process.env.INBOUND_REMINDER_DAYS;
  afterEach(() => { if (orig === undefined) delete process.env.INBOUND_REMINDER_DAYS; else process.env.INBOUND_REMINDER_DAYS = orig; });
  test('defaults to 3', () => { delete process.env.INBOUND_REMINDER_DAYS; expect(inb.reminderDays()).toBe(3); });
  test('0 disables, positive overrides, junk falls back to 3', () => {
    process.env.INBOUND_REMINDER_DAYS = '0'; expect(inb.reminderDays()).toBe(0);
    process.env.INBOUND_REMINDER_DAYS = '7'; expect(inb.reminderDays()).toBe(7);
    process.env.INBOUND_REMINDER_DAYS = 'abc'; expect(inb.reminderDays()).toBe(3);
    process.env.INBOUND_REMINDER_DAYS = '-2'; expect(inb.reminderDays()).toBe(3);
  });
});

describe('decideConfirmDeliveries kind=notice', () => {
  const client = { id: 4, notify_email: 'n@x.com', whitelist_notify_email: 'c@x.com', company_info: { companyName: 'Acme' } };
  test('banner says "notice" instead of "confirmation link"', () => {
    const d = confirmSvc.decideConfirmDeliveries({ client, opsEmail: 'ops@us.com', walletAddress: '0x1', kind: 'notice' });
    expect(d[1].noticeText).toMatch(/this notice was also sent/);
    const e = confirmSvc.decideConfirmDeliveries({ client: null, opsEmail: 'ops@us.com', walletAddress: '0x1', kind: 'notice' });
    expect(e[0].noticeText).toMatch(/The notice for wallet 0x1 was NOT sent/);
  });
  test('default kind is unchanged ("confirmation link")', () => {
    const e = confirmSvc.decideConfirmDeliveries({ client: null, opsEmail: 'ops@us.com', walletAddress: '0x1' });
    expect(e[0].noticeText).toMatch(/confirmation link for wallet 0x1 was NOT sent/);
  });
});

describe('isSumsubUrl (internal awaitingUser email may only carry Sumsub links)', () => {
  const { isSumsubUrl } = require('../src/services/unhosted-wallet-service');
  test('accepts https links on sumsub.com and its subdomains', () => {
    for (const u of ['https://in.sumsub.com/websdk/p/abc', 'https://api.sumsub.com/x', 'https://sumsub.com/', 'https://IN.SUMSUB.COM/p']) {
      expect(isSumsubUrl(u)).toBe(true);
    }
  });
  test('rejects this project\'s own links and look-alikes', () => {
    for (const u of [
      'http://localhost:3000/travel-rule.html?token=t&direction=in',
      'https://middle.example.com/travel-rule.html?token=t',
      'https://evil-sumsub.com/p', 'https://sumsub.com.evil.io/p', 'https://notsumsub.com/p',
      'http://in.sumsub.com/p',            // not https
      'javascript:alert(1)', '', null, undefined, 'not a url',
    ]) {
      expect(isSumsubUrl(u)).toBe(false);
    }
  });
});
