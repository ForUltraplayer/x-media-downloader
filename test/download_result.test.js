/**
 * @file download_result.test.js
 * @brief The button and the download counter must reflect files that were really saved, not downloads that merely started.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowser, openTweet, waitFor } = require('./harness.js');

const settled = (button) =>
  waitFor(() => !['idle', 'loading'].includes(button.state), 'the button to show a result');
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

test('every file saved: green result and all files counted', async () => {
  const browser = createBrowser();
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'done');
  assert.equal(button.label, '2/2');
  assert.equal(browser.sync.data.downloadCount, 2);
});

test('every download interrupted after it got an ID: failure with the reason, nothing counted', async () => {
  const browser = createBrowser({ a: { error: 'SERVER_BAD_CONTENT' }, b: { error: 'SERVER_BAD_CONTENT' } });
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'error');
  assert.match(button.title, /SERVER_BAD_CONTENT/);
  assert.equal(browser.sync.data.downloadCount ?? 0, 0);
});

test('one file interrupted: partial result with the reason, only saved files counted', async () => {
  const browser = createBrowser({ b: { error: 'FILE_NO_SPACE' } });
  const button = openTweet(browser, ['a', 'b', 'c']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'partial');
  assert.equal(button.label, '2/3');
  assert.match(button.title, /1개 실패.*FILE_NO_SPACE/);
  assert.equal(browser.sync.data.downloadCount, 2);
});

test('one download that cannot start: partial result with the reason', async () => {
  const browser = createBrowser({ b: { reject: 'Invalid filename' } });
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'partial');
  assert.match(button.title, /Invalid filename/);
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('a download still running is not reported as saved', async () => {
  const browser = createBrowser({ a: 'hold' });
  const button = openTweet(browser, ['a']);
  button.click();
  await waitFor(() => browser.downloads.size === 1, 'the download to start');
  await settle();
  assert.equal(button.state, 'loading');
  assert.equal(browser.sync.data.downloadCount ?? 0, 0);

  browser.emitState(1, 'complete');
  await settled(button);
  assert.equal(button.state, 'done');
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('a download that completes before its ID is returned is not missed', async () => {
  const browser = createBrowser({ a: 'complete_before_id' });
  const button = openTweet(browser, ['a']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'done');
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('the result survives a worker shutdown while files are downloading', async () => {
  const browser = createBrowser({ a: 'hold', b: 'hold' });
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await waitFor(() => browser.downloads.size === 2, 'the downloads to start');
  await settle();

  browser.stopWorker();
  browser.emitState(1, 'complete');
  browser.stopWorker();
  browser.emitState(2, 'interrupted', 'NETWORK_FAILED');
  await settled(button);
  assert.equal(button.state, 'partial');
  assert.equal(button.label, '1/2');
  assert.match(button.title, /NETWORK_FAILED/);
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('a download event lost because the worker stopped while handling it is recovered', async () => {
  const browser = createBrowser({ a: 'hold' });
  const button = openTweet(browser, ['a']);
  button.click();
  await waitFor(() => browser.downloads.size === 1, 'the download to start');
  await settle();

  browser.emitState(1, 'complete');
  browser.stopWorker();
  await settled(button);
  assert.equal(button.state, 'done');
  assert.equal(browser.sync.data.downloadCount, 1);
});

for (const fault of ['stopped before', 'stopped after', 'rejected']) {
  test(`files are counted exactly once when the counter write is ${fault}`, async () => {
    const browser = createBrowser({ a: 'hold', b: 'hold' });
    const start = (id) =>
      browser.sendMessage({
        type: 'DOWNLOAD_MEDIA',
        items: [{ type: 'image', url: `https://pbs.twimg.com/media/${id}?format=jpg&name=orig`, mediaId: id }],
        tweetId: '1'
      });
    const { jobId } = await start('a');
    await start('b');
    await settle();
    browser.sync.data.downloadCount = 10;

    browser.failNextCountWrite(fault);
    browser.emitState(1, 'complete');
    await settle();
    // The next event also completes a file, so the lost and the new increment meet in one update.
    browser.emitState(2, 'complete');
    await settle();
    assert.equal(browser.sync.data.downloadCount, 12);

    const result = await browser.sendMessage({ type: 'GET_DOWNLOAD_RESULT', jobId });
    assert.deepEqual([result.finished, result.completed], [true, 1]);
    await settle();
    assert.equal(browser.sync.data.downloadCount, 12);
  });

  test(`polling alone restores the count when the counter write is ${fault}`, async () => {
    const browser = createBrowser({ a: 'hold' });
    const { jobId } = await browser.sendMessage({
      type: 'DOWNLOAD_MEDIA',
      items: [{ type: 'image', url: 'https://pbs.twimg.com/media/a?format=jpg&name=orig', mediaId: 'a' }],
      tweetId: '1'
    });
    await settle();
    browser.failNextCountWrite(fault);
    browser.emitState(1, 'complete');
    await settle();
    for (let i = 0; i < 3; i++) await browser.sendMessage({ type: 'GET_DOWNLOAD_RESULT', jobId });
    assert.equal(browser.sync.data.downloadCount, 1);
  });
}

test('files a stopped worker never started are reported as failed instead of loading forever', async () => {
  const browser = createBrowser({ b: 'never_starts' });
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await waitFor(() => browser.downloads.get(1)?.state === 'complete', 'the first file to finish');
  await settle();
  assert.equal(button.state, 'loading');

  browser.stopWorker();
  await settled(button);
  assert.equal(button.state, 'partial');
  assert.equal(button.label, '1/2');
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('a failed file resumed later from the browser is counted once', async () => {
  const browser = createBrowser({ b: { error: 'NETWORK_FAILED' } });
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await settled(button);
  assert.equal(browser.sync.data.downloadCount, 1);

  browser.emitState(2, 'in_progress');
  browser.emitState(2, 'complete');
  await settle();
  assert.equal(browser.sync.data.downloadCount, 2);
});

test('pruning old results keeps the newest ones, whatever their IDs are', async () => {
  const browser = createBrowser();
  const request = {
    type: 'DOWNLOAD_MEDIA',
    items: [{ type: 'image', url: 'https://pbs.twimg.com/media/a?format=jpg&name=orig', mediaId: 'a' }],
    tweetId: '1'
  };
  const old = Object.fromEntries(
    Array.from({ length: 150 }, (_, i) => [
      `z${i}`,
      { createdAt: i, total: 1, starting: false, counted: 1, error: '', files: {} }
    ])
  );
  // "0" sorts before every other ID although it is the newest finished job.
  old['0'] = { createdAt: 1000, total: 1, starting: false, counted: 1, error: '', files: {} };
  await browser.session.set({ downloadJobs: old });

  assert.equal((await browser.sendMessage(request)).ok, true);
  await settle();
  const ids = Object.keys(browser.session.data.downloadJobs);
  assert.equal(ids.length, 101);
  assert.ok(ids.includes('0'));
  assert.ok(!ids.includes('z0'));
});

test('polling stops when X removes the tweet, and the file is still counted', async () => {
  const browser = createBrowser({ a: 'hold' });
  const button = openTweet(browser, ['a']);
  button.click();
  await waitFor(() => browser.downloads.size === 1, 'the download to start');
  await settle();
  button.removeFromPage();
  await settle();
  const pollsBefore = browser.messageCount;
  await settle();
  assert.equal(browser.messageCount, pollsBefore);

  browser.emitState(1, 'complete');
  await settle();
  assert.equal(browser.sync.data.downloadCount, 1);
});

test('a rejected media address counts as a failure with its reason', async () => {
  const browser = createBrowser();
  const { jobId } = await browser.sendMessage({
    type: 'DOWNLOAD_MEDIA',
    items: [
      { type: 'image', url: 'https://pbs.twimg.com/media/a?format=jpg&name=orig', mediaId: 'a' },
      { type: 'image', url: 'https://example.com/media/b?format=jpg', mediaId: 'b' }
    ],
    tweetId: '1'
  });
  await settle();
  const result = await browser.sendMessage({ type: 'GET_DOWNLOAD_RESULT', jobId });
  assert.deepEqual(
    [result.finished, result.completed, result.failed, result.error],
    [true, 1, 1, '지원하지 않는 미디어 주소']
  );
});

test('a failure stays visible until the next click, a success goes back to idle', async () => {
  const outcomes = {};
  const browser = createBrowser(outcomes);
  const button = openTweet(browser, ['a', 'b']);
  button.click();
  await settled(button);
  assert.equal(button.state, 'done');

  // Retry before the reset timer of the first result fires: it must not hide the second result.
  outcomes.b = { error: 'NETWORK_FAILED' };
  button.click();
  await settled(button);
  button.fireResetTimers();
  assert.equal(button.state, 'partial');

  outcomes.b = 'complete';
  button.click();
  await settled(button);
  assert.equal(button.state, 'done');
  button.fireResetTimers();
  assert.equal(button.state, 'idle');
});
