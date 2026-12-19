// WEB23: the public page carries no credential, local path or private-workspace reference, and the build artifact is the page alone.
import { test, expect } from '@playwright/test';
import { readFile, readdir } from 'node:fs/promises';
import { check } from '../scripts/public-check.mjs';

test('the public page passes the credential and origin check', async () => {
  expect(check(await readFile(new URL('../web.html', import.meta.url), 'utf8'))).toEqual([]);
});

test('the check refuses secrets, local paths, private references and unknown origins', () => {
  const bad = [
    '-----BEGIN PRIVATE KEY-----', 'ghp_' + 'a'.repeat(30), 'AKIA' + 'A'.repeat(16), 'Authorization: Bearer abcdefghijklmnop1234',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4', 'api_key = "abcdefgh1234"', '/Users/someone/work', 'http://localhost:5432',
    'fetch("/v1/organizations/x")', '<script src="apps/customer/main.mjs">', 'https://example.org/x',
  ];
  for (const text of bad) expect(check(text), text).not.toEqual([]);
  expect(check('see https://github.com/x and https://www.w3.org/2000/svg')).toEqual([]);
});

test('the build artifact is the page and its digest alone', async () => {
  expect((await readdir(new URL('../dist/', import.meta.url))).sort()).toEqual(['SHA256SUMS', 'web.html']);
});
