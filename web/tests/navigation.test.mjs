import { test } from 'node:test'
import assert from 'node:assert/strict'
import { navigationGroups, navigationForCapabilities } from '../src/navigation.ts'

test('member navigation places My Tasks in research and hides management entries', () => {
 const groups = navigationForCapabilities({})
 assert.equal(groups.some(group => group.id === 'management' || group.id === 'parameters'), false)
 const items = groups.flatMap(group => group.items)
 assert.equal(items.find(item => item.id === 'data').label, '我的任務')
 assert.equal(items.filter(item => item.id === 'data').length, 1)
 assert.equal(items.some(item => ['members', 'settings', 'margin-levels'].includes(item.id)), false)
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

test('參數設定 is its own group above 管理與設定 and holds 融資比例設定 for rule managers only', () => {
 const admin = navigationForCapabilities({ manage_data: true, manage_members: true, manage_sources: true, manage_rules: true })
 assert.deepEqual(admin.map(group => group.label), ['盤中即時', '盤後研究', '參數設定', '管理與設定'])
 assert.deepEqual(admin.find(group => group.id === 'parameters').items.map(item => item.label), ['融資比例設定'])
 assert.deepEqual(admin.find(group => group.id === 'management').items.map(item => item.label), ['資料中心', '會員管理', '設定'])
 // Without the rules capability the group has nothing to show and is left out.
 const operator = navigationForCapabilities({ manage_data: true, manage_members: true, manage_sources: true })
 assert.deepEqual(operator.map(group => group.id), ['intraday', 'afterhours', 'management'])
})

test('處置股 follows 市場篩選 in 盤後研究 for every member', () => {
 for (const capabilities of [{}, { manage_data: true, manage_members: true, manage_sources: true, manage_rules: true }]) {
  const items = navigationForCapabilities(capabilities).find(group => group.id === 'afterhours').items.map(item => item.id)
  assert.equal(items[items.indexOf('market') + 1], 'disposition')
 }
 assert.equal(navigationGroups.flatMap(group => group.items).find(item => item.id === 'disposition').label, '處置股')
})
