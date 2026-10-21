'use strict';
const { isAllowedForRole, isExempt } = require('../src/middleware/auth-middleware');

describe('isAllowedForRole', () => {
  test('admin and legacy sessions without a role keep full access', () => {
    for (const role of ['admin', undefined, null, '']) {
      expect(isAllowedForRole(role, '/travel-rule.html')).toBe(true);
      expect(isAllowedForRole(role, '/api/tr/txns')).toBe(true);
    }
  });
  test('counterparty_only: the counterparties page, its scripts and its APIs', () => {
    for (const path of ['/counterparties.html', '/js/counterparties.js', '/js/dom-utils.js',
      '/api/counterparties', '/api/counterparties/lookups', '/api/counterparties/12']) {
      expect(isAllowedForRole('counterparty_only', path)).toBe(true);
    }
  });
  test('counterparty_only: nothing else — main app, other APIs, look-alike prefixes', () => {
    for (const path of ['/', '/travel-rule.html', '/travel-rule-console.html', '/js/travel-rule.js', '/index.html',
      '/api/tr/credentials', '/api/fireblocks/workspaces', '/api/company-clients', '/api/audit-log',
      '/api/counterparties-evil', '/api/counterparties.evil', '/counterparties.html.bak']) {
      expect(isAllowedForRole('counterparty_only', path)).toBe(false);
    }
  });
  test('an unknown role is denied by default', () => {
    expect(isAllowedForRole('superuser', '/counterparties.html')).toBe(false);
  });
});

describe('isExempt (login wall allowlist)', () => {
  test('exact exempt paths', () => {
    for (const p of ['/health', '/login.html', '/auth/login', '/auth/logout', '/auth/me', '/api/tr/webhook', '/api/fireblocks/webhook',
      '/counterparty-confirm.html', '/js/counterparty-confirm.js', '/api/public/counterparty-confirm']) {
      expect(isExempt(p)).toBe(true);
    }
  });
  test('sub-paths of route entries stay exempt, but a file entry matches exactly only', () => {
    expect(isExempt('/api/tr/webhook/anything')).toBe(true);
    expect(isExempt('/login.html/extra')).toBe(false);
    expect(isExempt('/counterparty-confirm.html/extra')).toBe(false);
  });
  test('path traversal never counts as exempt (the login-wall bypass)', () => {
    for (const p of [
      '/counterparty-confirm.html/../travel-rule.html', '/login.html/../travel-rule.html', '/js/counterparty-confirm.js/../travel-rule.js',
      '/api/public/counterparty-confirm/../counterparties', '/health/../api/tr/credentials', '/health/%2e%2e/x',
      '/counterparty-confirm.html/..%2ftravel-rule.html', '/auth/me/..\\x',
    ]) {
      expect(isExempt(p)).toBe(false);
    }
  });
  test('non-exempt paths', () => {
    for (const p of ['/', '/travel-rule.html', '/api/tr/credentials', '/counterparties.html']) expect(isExempt(p)).toBe(false);
  });
});

describe('isAllowedForRole: traversal', () => {
  test('counterparty_only is denied any path with ..', () => {
    for (const p of ['/api/counterparties/../tr/credentials', '/counterparties.html/../travel-rule.html', '/api/counterparties/%2e%2e/x']) {
      expect(isAllowedForRole('counterparty_only', p)).toBe(false);
    }
  });
});
