'use strict';
const { buildWalletVerificationDeliveries } = require('../src/services/unhosted-wallet-service');
const { counterpartyGreetingName } = require('../src/services/counterparty-directory-service');

const WALLET = '0xabc';
const company = { counterparty_type: 'company', counterparty_info: { fullName: 'Kang Future Pty Ltd' }, client_notify_email: 'ops@kang.com' };
const individual = { counterparty_type: 'individual', counterparty_info: { firstName: 'Jack', lastName: 'Posek' }, client_notify_email: 'jack@x.com' };

describe('counterpartyGreetingName', () => {
  test('company -> full name', () => expect(counterpartyGreetingName(company)).toBe('Kang Future Pty Ltd'));
  test('individual -> first name only', () => expect(counterpartyGreetingName(individual)).toBe('Jack'));
  test('missing name -> undefined (template falls back to "Customer")', () => {
    expect(counterpartyGreetingName({ counterparty_type: 'individual', counterparty_info: {} })).toBeUndefined();
    expect(counterpartyGreetingName(null)).toBeUndefined();
  });
});

describe('buildWalletVerificationDeliveries', () => {
  test('counterparty email present -> counterparty + internal copy, greeted by counterparty name', () => {
    const d = buildWalletVerificationDeliveries({ notifyEntry: company, anyEntry: company, walletAddress: WALLET, opsEmail: 'compliance@us.com' });
    expect(d.map(x => x.toEmail)).toEqual(['ops@kang.com', 'compliance@us.com']);
    expect(d.every(x => x.toName === 'Kang Future Pty Ltd')).toBe(true);
    expect(d[0].noticeText).toBeUndefined();
    expect(d[1].noticeText).toMatch(/ops@kang\.com/);
  });

  test('individual counterparty is greeted by first name', () => {
    const d = buildWalletVerificationDeliveries({ notifyEntry: individual, anyEntry: individual, walletAddress: WALLET, opsEmail: null });
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ toEmail: 'jack@x.com', toName: 'Jack', role: 'counterparty' });
  });

  test('same address for counterparty and ops is sent once', () => {
    const d = buildWalletVerificationDeliveries({ notifyEntry: company, anyEntry: company, walletAddress: WALLET, opsEmail: 'OPS@kang.com' });
    expect(d).toHaveLength(1);
  });

  test('entry exists but no email -> ops only, with "no client email" warning', () => {
    const entry = { ...company, client_notify_email: null };
    const d = buildWalletVerificationDeliveries({ notifyEntry: null, anyEntry: entry, walletAddress: WALLET, opsEmail: 'compliance@us.com' });
    expect(d).toHaveLength(1);
    expect(d[0].toEmail).toBe('compliance@us.com');
    expect(d[0].noticeText).toMatch(/NOT sent to the counterparty/);
    expect(d[0].noticeText).toMatch(/no counterparty notification email/);
  });

  test('wallet not in directory -> ops only, warning says so', () => {
    const d = buildWalletVerificationDeliveries({ notifyEntry: null, anyEntry: null, walletAddress: WALLET, opsEmail: 'compliance@us.com' });
    expect(d).toHaveLength(1);
    expect(d[0].noticeText).toMatch(/not found in the counterparty directory/);
    expect(d[0].toName).toBeUndefined();
  });

  test('no counterparty email and no ops email -> nobody', () => {
    expect(buildWalletVerificationDeliveries({ notifyEntry: null, anyEntry: null, walletAddress: WALLET, opsEmail: '' })).toEqual([]);
  });
});
