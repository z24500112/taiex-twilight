async function ctrlWheel(page, deltaY) {
  await page.keyboard.down('Control')
  try {
    await page.mouse.wheel(0, deltaY)
  } finally {
    await page.keyboard.up('Control')
  }
}
module.exports = { ctrlWheel }
