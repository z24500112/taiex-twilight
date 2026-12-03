const assert = require('node:assert/strict')
const {resolve} = require('node:path')
const {PNG} = require(resolve(require.resolve('playwright-core/package.json'), '../lib/utilsBundle.js'))

// The original Pine study gives each row an opaque background. Measure it
// independently of the stock candles, axis labels and the pane's dimensions.
function findRows(png, palette) {
  const rows = palette.map(column=>column.map(rgb=>({rgb,left:png.width,top:png.height,right:-1,bottom:-1})))
  const colors = new Map(rows.flat().map(box => {
    const [r,g,b] = box.rgb
    return [r * 65536 + g * 256 + b, box]
  }))
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const box = colors.get(png.data.readUIntBE(4 * (y * png.width + x), 3))
      if (!box) continue
      box.left = Math.min(box.left, x)
      box.right = Math.max(box.right, x)
      box.top = Math.min(box.top, y)
      box.bottom = Math.max(box.bottom, y)
    }
  }
  for(const box of rows.flat()) assert.ok(box.right>=box.left,'Missing row, background RGB '+box.rgb.join(','))
  return rows
}

function tableTextRows(bytes) {
  const png = PNG.sync.read(bytes)
  const palette = Array.from({length:3}, (_,g) => Array.from({length:6}, (_,r) => [64+g*38,51+r*23,97]))
  return findRows(png,palette).map(column => column.map(box => {
    const ink = []
    const [br,bg,bb] = box.rgb
    const inset = Math.floor((box.right-box.left) / 8)
    for (let y = box.top; y <= box.bottom; y++) {
      for (let x = box.left+inset; x <= box.right-inset; x++) {
        const p = 4 * (y * png.width + x)
        const alpha = (png.data[p]-br) / (255-br)
        if (alpha < 0.35 || Math.abs(png.data[p+1]-bg-(241-bg)*alpha)>6 ||
            Math.abs(png.data[p+2]-bb-(204-bb)*alpha)>6) continue
        const offset = y-box.top, run = ink.at(-1)
        if (run && run[1]+1===offset) run[1]=offset
        else ink.push([offset,offset])
        break
      }
    }
    return {top:box.top, height:box.bottom-box.top+1, width:box.right-box.left+1, ink}
  }))
}

function compareTextRows(site, native, sample) {
  const differences = []
  const check = (group,row,field,actual,expected,tolerance) => {
    if (Math.abs(actual-expected)>tolerance) differences.push({group,row,field,actual,expected,tolerance})
  }
  for (const [group,column] of native.entries()) {
    for (const [row,ref] of column.entries()) {
      const cell = site[group][row]
      // Rasterizing half-device-pixel edges can reduce the opaque fill by one
      // pixel on either side. Check cumulative edges as well as individual rows.
      check(group,row,'height',cell.height,ref.height,2)
      check(group,row,'top',cell.top-site[group][0].top,ref.top-column[0].top,2)
      const size = (sample==='Extended' ? [1,5,7,13,24,36] : [8,10,12,14,17,20])[row]
      if (size<8) continue
      check(group,row,'lines',cell.ink.length,ref.ink.length,0)
      if (group===2 && ref.ink.length===3 && cell.ink.length===3) {
        const spacing = c => c.ink[2][0]-c.ink[1][0]
        check(group,row,'line-spacing',spacing(cell),spacing(ref),2)
      }
    }
  }
  return differences
}

function tableBorderRows(bytes) {
  const palette = Array.from({length:9}, (_,g) => Array.from({length:3}, (_,r) => [50+18*g,55+41*r,83]))
  return findRows(PNG.sync.read(bytes),palette).map(column=>column.map(box=>({
    height:box.bottom-box.top+1,top:box.top-column[0].top
  })))
}

function compareBorderRows(site,native) {
  const differences = []
  for(const [group,rows] of native.entries()) for(const [row,ref] of rows.entries()) {
    for(const field of ['height','top']) {
      const actual=site[group][row][field]
      if(Math.abs(actual-ref[field])>2) differences.push({group,row,field,actual,expected:ref[field],tolerance:2})
    }
  }
  return differences
}

module.exports = {tableTextRows,compareTextRows,tableBorderRows,compareBorderRows}
