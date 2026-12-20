import { test } from 'node:test'
import assert from 'node:assert/strict'
import { newsColumns, newsMax, newsShown, newsTime, nextTab, saveFeed, savedFeed, stocksShown } from '../src/news.ts'

test('盤後總覽 news: two columns, each with its two feeds (user, 2026-12-20)', () => {
  assert.deepEqual(newsColumns.map(c => [c.title, c.feeds.map(f => f.label)]),
    [['投顧新聞', ['投顧觀點', '台股要聞']], ['國際新聞', ['國際財經', '國際要聞', '英文媒體']]])
  assert.deepEqual(newsColumns.flatMap(c => c.feeds.map(f => f.id)), ['advisor', 'tw', 'world_finance', 'world', 'english'])
  // 英文媒體 (user, 2026-12-21) is English; the sources behind each feed show.
  assert.deepEqual(newsColumns.flatMap(c => c.feeds.filter(f => f.lang).map(f => f.id + ':' + f.lang)), ['english:en'])
  assert.equal(newsColumns[0].feeds[1].source, '鉅亨網、Yahoo股市、經濟日報、MoneyDJ、工商時報')
  assert.equal(newsShown, 8)
  assert.equal(newsMax, 50)
  assert.equal(stocksShown, 2)
})

test('a headline\'s time is Taipei\'s: the time today, the date before', () => {
  const now = new Date('2026-12-20T13:00:00Z') // 21:00 in Taipei
  assert.equal(newsTime('2026-12-20T13:35:00Z', now), '21:35')
  assert.equal(newsTime('2026-12-20T00:10:00+08:00', now), '00:10')
  // 23:50 on the 19th in Taipei is the day before, though it is the 19th in UTC too.
  assert.equal(newsTime('2026-12-19T15:50:00Z', now), '12/19 23:50')
  // 16:30 UTC on the 19th is already the 20th in Taipei.
  assert.equal(newsTime('2026-12-19T16:30:00Z', now), '00:30')
})

test('each column remembers its feed', () => {
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  const [left, right] = newsColumns
  assert.equal(savedFeed(left, storage), 'advisor')
  assert.equal(savedFeed(left, undefined), 'advisor')
  saveFeed(left, 'tw', storage)
  saveFeed(right, 'world', storage)
  assert.equal(savedFeed(left, storage), 'tw')
  assert.equal(savedFeed(right, storage), 'world')
  // Another column's feed, or one no longer offered, falls back to the first.
  store.set('news-feed:tw-market', 'world')
  assert.equal(savedFeed(left, storage), 'advisor')
  const broken = { getItem: () => { throw Error('blocked') }, setItem: () => { throw Error('blocked') } }
  assert.equal(savedFeed(right, broken), 'world_finance')
  saveFeed(right, 'world', broken)
})

test('the arrow, Home and End keys move between a column\'s feeds', () => {
  assert.equal(nextTab('ArrowRight', 0, 2), 1)
  assert.equal(nextTab('ArrowRight', 1, 2), 0)
  assert.equal(nextTab('ArrowLeft', 0, 2), 1)
  assert.equal(nextTab('Home', 1, 2), 0)
  assert.equal(nextTab('End', 0, 2), 1)
  assert.equal(nextTab('Enter', 0, 2), null)
})
