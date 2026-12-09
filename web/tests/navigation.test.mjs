import { test } from 'node:test'
import assert from 'node:assert/strict'
import { navigationGroups, navigationForCapabilities } from '../src/navigation.ts'

test('member navigation places My Tasks in research and hides management entries', () => {
 const groups = navigationForCapabilities({})
 assert.equal(groups.some(group => group.id === 'management'), false)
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
