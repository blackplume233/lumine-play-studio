import assert from 'node:assert/strict';
import test from 'node:test';
import { webFetch, webSearch } from './web-tools.mjs';

test('web fetch strips scripts, truncates text, and checks redirect destinations', async () => {
  const fetchFn = async (url) => url.endsWith('/guide')
    ? new Response(`<main>${'guide '.repeat(60)}</main><script>privateScript()</script>`, {
      headers: { 'content-type': 'text/html' },
    })
    : new Response(null, { status: 302, headers: { location: 'http://[::ffff:7f00:1]/' } });
  const result = await webFetch({ url: 'https://example.com/guide', max_chars: 200 }, { fetchFn });
  assert.equal(result.truncated, true);
  assert.match(result.content, /^guide .*\n\.\.\.\[已截断\]$/);
  assert.doesNotMatch(result.content, /privateScript|<main>/);
  await assert.rejects(webFetch({ url: 'https://example.com/redirect' }, { fetchFn }), /拒绝访问/);
});

test('web fetch rejects loopback addresses returned by the connection resolver', async () => {
  await assert.rejects(webFetch({ url: 'http://localhost./' }),
    (error) => error.cause?.message === '拒绝连接到本机、内网或元数据地址');
});

test('custom web search keeps the provider token out of results', async () => {
  const token = 'fake-search-provider-token';
  const result = await webSearch({ query: 'game guide' }, {
    env: { LUMINE_WEB_SEARCH_URL: 'https://example.com/search', LUMINE_WEB_SEARCH_TOKEN: token },
    fetchFn: async (_url, init) => {
      assert.equal(init.headers.Authorization, `Bearer ${token}`);
      assert.equal(init.redirect, 'error');
      return Response.json({ results: [{ title: 'Game guide', snippet: `Echo: ${token}` }] });
    },
  });
  assert.equal(result.results[0].title, 'Game guide');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('Chinese guide search returns the direct public result and its summary', async () => {
  const result = await webSearch({ query: '星布谷地 星订单', limit: 2 }, {
    env: {},
    fetchFn: async (url, init) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.hostname, 'www.so.com');
      assert.equal(endpoint.searchParams.get('q'), '星布谷地 星订单');
      assert.equal(init.redirect, 'error');
      return new Response(`
        <h3 class="res-title"><a data-mdurl="http://127.0.0.1/">Invalid</a></h3>
        <h3 class="res-title "><a href="https://www.so.com/link?m=tracking"
          data-mdurl="https://example.com/guide?a=1&amp;b=2">《星布谷地》<em>星订单</em></a></h3>
        <p class="res-desc"><span data-result-summary>从<em>手机菜单</em>打开。</span></p>
        <h3 class="res-title"><a data-mdurl="https://example.com/guide?a=1&amp;b=2">Duplicate</a></h3>
      `);
    },
  });
  assert.equal(result.provider, 'so');
  assert.deepEqual(result.results, [{
    title: '《星布谷地》 星订单', url: 'https://example.com/guide?a=1&b=2', snippet: '从 手机菜单 打开。',
  }]);
});

test('a search challenge does not look like a successful empty search', async () => {
  await assert.rejects(webSearch({ query: 'game guide' }, {
    env: {}, fetchFn: async () => new Response('<title>Challenge</title>', { status: 202 }),
  }), /duckduckgo 搜索返回 HTTP 202/);
});
