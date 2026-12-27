import { test } from 'node:test'
import assert from 'node:assert/strict'
import { navigationGroups, navigationForCapabilities } from '../src/navigation.ts'

test('member navigation places My Tasks in research and hides management entries', () => {
 const groups = navigationForCapabilities({})
 assert.equal(groups.some(group => group.id === 'management'), false)
 // 參數設定 shows a member Excel 分析規則 alone.
 assert.deepEqual(groups.find(group => group.id === 'parameters').items.map(item => item.id), ['rules'])
 const items = groups.flatMap(group => group.items)
 assert.equal(items.find(item => item.id === 'data').label, '我的任務')
 assert.equal(items.filter(item => item.id === 'data').length, 1)
 assert.equal(items.some(item => ['members', 'notify-admin', 'ai-admin', 'ai', 'settings', 'margin-levels'].includes(item.id)), false)
 assert.equal(groups.find(group => group.id === 'afterhours').items.at(-1).id, 'data')
})

test('admin retains Data Center without member navigation mutating the shared catalog', () => {
 const before = structuredClone(navigationGroups)
 const member = navigationForCapabilities()
 member[0].items[0].label = 'changed'
 const admin = navigationForCapabilities({ manage_data: true, manage_members: true, manage_sources: true, manage_rules: true })
 assert.deepEqual(admin, before)
 assert.deepEqual(navigationGroups, before)
 assert.equal(admin.flatMap(group => group.items).some(item => item.label === '我的任務'), false)
})

test('參數設定 is its own group above 管理與設定: Excel 分析規則 for everyone, 融資比例設定 for rule managers only', () => {
 const admin = navigationForCapabilities({ manage_data: true, manage_members: true, manage_sources: true, manage_rules: true })
 assert.deepEqual(admin.map(group => group.label), ['盤中即時', '當沖', '盤後研究', '參數設定', '管理與設定'])
 assert.deepEqual(admin.find(group => group.id === 'parameters').items.map(item => item.label), ['Excel 分析規則', '融資比例設定'])
 assert.deepEqual(admin.find(group => group.id === 'management').items.map(item => item.label), ['資料中心', '會員管理', '通知管理', 'AI 管理', '設定'])
 // 2026-12-15: Excel 分析規則 moved from 盤後研究 into 參數設定.
 assert.equal(admin.find(group => group.id === 'afterhours').items.some(item => item.id === 'rules'), false)
 // Without the rules capability the group keeps Excel 分析規則 alone.
 const operator = navigationForCapabilities({ manage_data: true, manage_members: true, manage_sources: true })
 assert.deepEqual(operator.map(group => group.id), ['intraday', 'daytrade', 'afterhours', 'parameters', 'management'])
 assert.deepEqual(operator.find(group => group.id === 'parameters').items.map(item => item.id), ['rules'])
})

test('處置股 follows 市場篩選 in 盤後研究 for every member', () => {
 for (const capabilities of [{}, { manage_data: true, manage_members: true, manage_sources: true, manage_rules: true }]) {
  const items = navigationForCapabilities(capabilities).find(group => group.id === 'afterhours').items.map(item => item.id)
  assert.equal(items[items.indexOf('market') + 1], 'disposition')
 }
 assert.equal(navigationGroups.flatMap(group => group.items).find(item => item.id === 'disposition').label, '處置股')
})

test('當沖 is its own menu group with the 隔日當沖名單 for every member', () => {
 for (const capabilities of [{}, { manage_data: true, manage_members: true, manage_sources: true, manage_rules: true }]) {
  const groups = navigationForCapabilities(capabilities)
  const group = groups.find(group => group.id === 'daytrade')
  assert.deepEqual(group.items.map(item => [item.id, item.label]), [['daytrade', '隔日當沖名單']])
  assert.equal(groups.indexOf(group), 1)
  assert.equal(groups.find(group => group.id === 'afterhours').items.some(item => item.id === 'daytrade'), false)
 }
})

test('通知設定 follows Pine 腳本通知 in 盤後研究 for every member', () => {
 for (const capabilities of [{}, { manage_data: true, manage_members: true, manage_sources: true, manage_rules: true }]) {
  const items = navigationForCapabilities(capabilities).find(group => group.id === 'afterhours').items
  const ids = items.map(item => item.id)
  assert.equal(ids[ids.indexOf('pine-notify') + 1], 'notify')
  assert.equal(items.find(item => item.id === 'notify').label, '通知設定')
 }
})

test('AI 連線 follows 通知設定 once it is open to the member; AI 管理 is an administrator\'s', () => {
 for (const capabilities of [{}, { manage_data: true, manage_members: true, manage_sources: true, manage_rules: true }]) {
  assert.equal(navigationForCapabilities(capabilities).flatMap(group => group.items).some(item => item.id === 'ai'), false)
  const ids = navigationForCapabilities(capabilities, true, true).find(group => group.id === 'afterhours').items.map(item => item.id)
  assert.equal(ids[ids.indexOf('notify') + 1], 'ai')
 }
 assert.equal(navigationForCapabilities({}, false, true).flatMap(group => group.items).some(item => item.id === 'ai-admin'), false)
})
