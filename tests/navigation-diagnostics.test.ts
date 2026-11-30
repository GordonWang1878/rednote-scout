import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NavigationDiagnostic, pageCategory, phaseDurations, sameRequestUrl } from '../src/driver/navigation-diagnostics.js';

test('timeout diagnostics retain useful codes and categories without URLs or secret text', () => {
  const d = new NavigationDiagnostic();
  d.response('https://www.xiaohongshu.com/search_result?keyword=private&xsec_token=secret', 503);
  d.failure(-105, 'net::ERR_NAME_NOT_RESOLVED https://private.invalid/?token=secret');
  d.captureFailures++;
  d.documentFinishedCount++;
  d.captureStartedCount++;
  d.navigationStarted = true;
  d.documentRequests++;
  d.requestFailure('net::ERR_CONNECTION_RESET https://private.invalid/?token=secret');
  const result = d.snapshot('https://www.xiaohongshu.com/search_result?keyword=private', 'data:text/html,<title>secret</title>', 20001);
  assert.deepEqual(result, { targetPage: 'search', currentPage: 'placeholder', elapsedMs: 20001, navigationStarted: true, loadingMainFrame: false, waitingForResponse: false, documentRequests: 1, requestFailures: 1, requestErrorName: 'ERR_CONNECTION_RESET', responseCount: 1, documentFinishedCount: 1, captureStartedCount: 1, lastStatus: 503, lastResponsePage: 'search', captureFailures: 1, loadErrorCode: -105, loadErrorName: 'ERR_NAME_NOT_RESOLVED' });
  assert.doesNotMatch(JSON.stringify(result), /secret|private|https/);
  assert.equal(pageCategory('https://www.xiaohongshu.com/user/profile/private-id?token=secret'), 'creator');
  assert.equal(pageCategory('https://example.com/login?token=secret'), 'other_host');
});

test('phase durations retain only validated numeric timings', () => {
  assert.deepEqual(phaseDurations({ dnsStart: 1, dnsEnd: 10.6, connectStart: -1, connectEnd: 3, sendEnd: 20, receiveHeadersEnd: 1020, private: 'secret' }), { dns: 10, wait: 1000 });
  assert.deepEqual(phaseDurations({ dnsStart: 4, dnsEnd: 3, proxyStart: 0, proxyEnd: Infinity }), {});
});

test('request correlation ignores URL fragments but not different queries', () => {
  assert.equal(sameRequestUrl('https://www.xiaohongshu.com:443/search_result?keyword=FDE', 'https://www.xiaohongshu.com/search_result?keyword=FDE#section'), true);
  assert.equal(sameRequestUrl('https://www.xiaohongshu.com/search_result?keyword=other', 'https://www.xiaohongshu.com/search_result?keyword=FDE'), false);
  assert.equal(sameRequestUrl('bad', 'bad'), false);
});

test('untrusted error text and invalid status are not retained', () => {
  const d = new NavigationDiagnostic();
  d.response('invalid secret URL', 9999);
  d.failure('secret', 'private user information');
  const result = d.snapshot('invalid', 'invalid', 20);
  assert.equal(result.loadErrorCode, null);
  assert.equal(result.loadErrorName, null);
  assert.equal(result.lastStatus, null);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|invalid/);
});

test('proxy errors retain their fixed Chromium error code without private text', () => {
  const d = new NavigationDiagnostic();
  d.requestFailure('net::ERR_TUNNEL_CONNECTION_FAILED https://private.invalid/?token=secret');
  assert.equal(d.requestErrorName, 'ERR_TUNNEL_CONNECTION_FAILED');
  assert.doesNotMatch(JSON.stringify(d), /private|secret|https/);
});
