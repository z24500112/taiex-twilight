// Regenerate the public-manual name inventory. Only names and their manual
// sections are retained, never descriptions, source examples or page assets.
const { chromium } = require('playwright')
const { writeFile } = require('node:fs/promises')
const path = require('node:path')

async function main() {
  const base = 'https://www.tradingview.com/pine-script-reference/'
  const browser = await chromium.launch({headless: true, channel: 'chrome'})
  try {
    const catalog = {source: base, versions: {}}
    const page = await browser.newPage({locale: 'en-US'})
    await page.goto(base + 'v6/', {waitUntil: 'domcontentloaded'})
    await page.waitForSelector('.tv-pine-reference-item__header')
    const versions = await page.locator('select').evaluate(select =>
      [...select.options].map(o => o.value).filter(value => /^\d+$/.test(value)))
    if (!versions.includes('6')) throw Error('Manual version selector changed')
    for (const version of versions.sort()) {
      const url = base + 'v' + version + '/'
      const response = await page.goto(url, {waitUntil: 'domcontentloaded'})
      if (!response.ok() || page.url() !== url) throw Error('Unavailable version ' + version)
      await page.waitForFunction(v => document.querySelector('select')?.value === v
        && document.querySelectorAll('h3.tv-pine-reference-item__header').length > 100, version)
      const groups = await page.evaluate(() => {
        const result = {}
        let section
        for (const el of document.querySelectorAll('h2, h3.tv-pine-reference-item__header')) {
          const name = el.textContent.trim()
          if (el.tagName === 'H2') {
            section = name
            result[section] = []
          } else if (section && name) {
            const identifier = name.replace(/\(\)$/, '')
            if (!result[section].includes(identifier)) result[section].push(identifier)
          }
        }
        return result
      })
      if (!groups.Functions?.length || !groups.Variables?.includes('close')) throw Error('Incomplete index: ' + url)
      catalog.versions[version] = {url, groups}
      console.log(version, Object.values(groups).reduce((n, group) => n + group.length, 0))
    }
    await writeFile(path.join(__dirname, '../web/pine-reference.json'), JSON.stringify(catalog, null, 2) + '\n')
  } finally {
    await browser.close()
  }
}

main().catch(error => {console.error(error.message); process.exitCode = 1})
