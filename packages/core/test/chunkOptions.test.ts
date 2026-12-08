import { describe, it, expect } from 'vitest'
import { SheepShuttle } from '@sheep-family/core'
import { decode as decodeToon } from '@toon-format/toon'
import type { ShWvData } from '@sheep-family/types'

describe('SheepShuttle: restoreHtmlTags & minimizeSheepTags', () => {
  it('restores placeholders and unescapes &lt;/&gt; in ShWvData (including history) and clears placeholders', () => {
    const shuttle = new SheepShuttle()
    const data: ShWvData = {
      meta: { bilingualPath: 'test.shwv', files: [], sourceLang: 'zh', targetLang: 'ja' },
      body: {
        units: [
          {
            idx: 1,
            src: '{@0}Hello{@1}',
            pre: '{@0}下訳{@1}',
            tgt: '{@0}こんにちは{@1}',
            placeholders: { 0: '&lt;b&gt;', 1: '</b>' },
            ref: {
              tms: [{ src: '{@0}Hi{@1}', tgt: '{@0}やあ{@1}', ratio: 90, diff: '' }],
              tb: [],
              quoted: [],
              quoted100: [],
            },
          },
        ],
      },
    }
    shuttle.setNewData(data)

    const updated = shuttle.restoreHtmlTags()
    expect(updated).toBe(1)

    const unit = shuttle.data!.body.units[0]!
    expect(unit.src).toBe('<b>Hello</b>')
    expect(unit.pre).toBe('<b>下訳</b>')
    expect(unit.tgt).toBe('<b>こんにちは</b>')
    expect(unit.placeholders).toEqual({})
    expect(unit.ref.tms[0]!.src).toBe('<b>Hi</b>')
    expect(unit.ref.tms[0]!.tgt).toBe('<b>やあ</b>')
  })

  it('minimizes consecutive {@N} placeholders into {@*N} in ShWvData and reflects in JSONL/TOON chunks', () => {
    const shuttle = new SheepShuttle()
    const data: ShWvData = {
      meta: { bilingualPath: 'test.shwv', files: [], sourceLang: 'zh', targetLang: 'ja' },
      body: {
        units: [
          {
            idx: 1,
            src: '可在以下道具中选择1个获得：{@0}{@1}{@2}{@3}{@4}{@2}{@5}{@6}{@2}{@7}{@8}{@2}武圣{@9}{@10}{@2}{@11}{@12}{@2}{@13}{@14}{@2}特技卷轴',
            pre: '',
            tgt: '以下から1つ選択：{@0}{@1}武聖{@2}特技巻軸',
            placeholders: {},
            ref: {
              tms: [{ src: 'A{@0}{@1}{@2}B', tgt: 'A{@0}{@1}B', ratio: 85, diff: '' }],
              tb: [],
              quoted: [],
              quoted100: [],
            },
          },
        ],
      },
    }
    shuttle.setNewData(data)

    const updated = shuttle.minimizeSheepTags()
    expect(updated).toBe(1)

    const unit = shuttle.data!.body.units[0]!
    expect(unit.src).toBe('可在以下道具中选择1个获得：{@*12}武圣{@*9}特技卷轴')
    expect(unit.tgt).toBe('以下から1つ選択：{@*2}武聖{@2}特技巻軸')
    expect(unit.ref.tms[0]!.src).toBe('A{@*3}B')
    expect(unit.ref.tms[0]!.tgt).toBe('A{@*2}B')

    // JSONL chunk reflects minimized tags
    shuttle.createChunks('data', 4000, 'CHECK', { src: true, tgt: true, history: true })
    const parsedJsonl = JSON.parse(shuttle.chunks[0]!.data)
    expect(parsedJsonl.src).toBe('可在以下道具中选择1个获得：{@*12}武圣{@*9}特技卷轴')

    // TOON chunk reflects minimized tags
    shuttle.createChunks('data', 4000, 'CHECK', { src: true, tgt: true, useToon: true, format: 'toon' })
    const decodedToon = decodeToon(shuttle.chunks[0]!.data) as any[]
    expect(decodedToon[0].src).toBe('可在以下道具中选择1个获得：{@*12}武圣{@*9}特技卷轴')
  })

  it('allows re-analyzing ShWvData after tag minimization', async () => {
    const shuttle = new SheepShuttle()
    const data: ShWvData = {
      meta: { bilingualPath: 'test.shwv', files: [], sourceLang: 'en', targetLang: 'ja' },
      body: {
        units: [
          {
            idx: 1,
            src: '{@0}{@1}Hello',
            pre: '',
            tgt: '',
            placeholders: {},
            ref: { tms: [{ src: 'old', tgt: 'old', ratio: 80, diff: '' }], tb: [], quoted: [], quoted100: [] },
          },
        ],
      },
    }
    shuttle.setNewData(data)
    shuttle.minimizeSheepTags()
    await shuttle.analyze()

    expect(shuttle.data!.body.units[0]!.src).toBe('{@*2}Hello')
    expect(shuttle.data!.body.units[0]!.ref.tms).toEqual([])
  })
})
