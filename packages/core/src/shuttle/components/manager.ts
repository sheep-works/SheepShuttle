import type { ShWvData, ShWvUnit, ShWvRefTm, ExportPair, ChunkedJsonlItem, ManagedDataType, ChunkOptions, ApplyTermsOptions } from '@sheep-family/types'
import { createChunkOptions } from '@sheep-family/types'
import { encode } from '@toon-format/toon'
import { restorePlaceholders } from '../../qa/qaChecker.js'
import { unescapeAngleBrackets, minimizeConsecutiveSheepTags } from './chunkTextHelper.js'
import type { SheepShuttle } from '../sheepShuttle.js'

export class ShuttleManager {
  private parent: SheepShuttle

  constructor(parent: SheepShuttle) {
    this.parent = parent
  }

  getPairs(units: ShWvUnit[]): ExportPair[] {
    return units.map(unit => ({
      src: unit.src,
      tgt: unit.tgt || unit.pre || '',
    }))
  }

  /**
   * カウント処理
   * @param units TranslationPair または ShWvUnit の配列
   * @param countUnit "CHARA" 単位（単純な文字数）または "WORD" 単位（単語数ベースの概算）
   * @returns srcとtgtのそれぞれのカウント数
   */
  countUnits(units: Array<{ src: string, tgt?: string, pre?: string }>, countUnit: "CHARA" | "WORD"): { src: number, tgt: number } {
    let srcCount = 0;
    let tgtCount = 0;

    for (const u of units) {
      const srcText = u.src || '';
      const tgtText = u.tgt || u.pre || '';

      if (countUnit === 'CHARA') {
        srcCount += srcText.length;
        tgtCount += tgtText.length;
      } else {
        // WORD count (英数字以外の前後にスペースを入れて分割することでCJKも1文字1単語として概算カウントするハック)
        const tokenize = (text: string) => {
          const spaced = text.replace(/([^\w\s])/g, ' $1 ');
          const tokens = spaced.split(/\s+/).filter(t => t.trim().length > 0);
          return tokens.length;
        };
        srcCount += tokenize(srcText);
        tgtCount += tokenize(tgtText);
      }
    }

    return { src: srcCount, tgt: tgtCount };
  }

  /**
   * ウェイト計算のための、TM一致率ごとのカウント集計（srcのみ）
   * @param data ShWvData
   * @param countUnit "CHARA" または "WORD"
   * @returns 5つのセクション（100%, 95-99%, 85-94%, 75-84%, 0-74%）ごとのカウント数の配列
   */
  calculateTieredCounts(data: ShWvData, countUnit: "CHARA" | "WORD"): number[] {
    const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0]; // 100%, 95-99%, 85-94%, 75-84%, 0-74%

    const tokenize = (text: string) => {
      const spaced = text.replace(/([^\w\s])/g, ' $1 ');
      const tokens = spaced.split(/\s+/).filter(t => t.trim().length > 0);
      return tokens.length;
    };

    for (const unit of data.body.units) {
      let maxRatio = 0;
      if (unit.ref && unit.ref.tms && unit.ref.tms.length > 0) {
        maxRatio = Math.max(...unit.ref.tms.map(tm => tm.ratio));
      }

      let count = 0;
      if (countUnit === 'CHARA') {
        count = unit.src.length;
      } else {
        count = tokenize(unit.src);
      }

      if (maxRatio === 100) {
        counts[0] += count;
      } else if (maxRatio >= 95) {
        counts[1] += count;
      } else if (maxRatio >= 85) {
        counts[2] += count;
      } else if (maxRatio >= 75) {
        counts[3] += count;
      } else {
        counts[4] += count;
      }
    }

    return counts;
  }

  formatCsv(pairs: ExportPair[]): string {
    const header = 'src,tgt'
    const rows = pairs.map(pair => {
      const src = `"${pair.src.replace(/"/g, '""')}"`
      const tgt = `"${pair.tgt.replace(/"/g, '""')}"`
      return `${src},${tgt}`
    })
    return [header, ...rows].join('\n')
  }

  splitByFile(data: ShWvData): Map<string, ExportPair[]> {
    const result = new Map<string, ExportPair[]>()
    for (const file of data.meta.files) {
      const fileUnits = data.body.units.filter(u => u.idx >= file.start && u.idx <= file.end)
      const pairs = this.getPairs(fileUnits)
      const name = file.name.replace(/\.[^.]+$/, '') + '.json'
      result.set(name, pairs)
    }
    return result
  }

  splitByLength(data: ShWvData, maxLength: number): Map<number, ExportPair[]> {
    const result = new Map<number, ExportPair[]>()
    let currentChunk: ExportPair[] = []
    let currentLen = 0
    let chunkIdx = 0

    for (const unit of data.body.units) {
      const tgtText = unit.tgt || unit.pre || ''
      const pair: ExportPair = { src: unit.src, tgt: tgtText }
      const pairStr = JSON.stringify(pair)
      const len = pairStr.length

      if (currentLen + len > maxLength && currentChunk.length > 0) {
        result.set(chunkIdx, currentChunk)
        currentChunk = []
        currentLen = 0
      }

      currentChunk.push(pair)
      currentLen += len
    }

    if (currentChunk.length > 0) {
      result.set(chunkIdx, currentChunk)
    }

    return result
  }

  getJsonlContent(units: ShWvUnit[]): string {
    const lines: string[] = []
    for (const unit of units) {
      const tgtText = unit.tgt || unit.pre || ''
      const historyObj = unit.ref?.tms
        ? unit.ref.tms.map((tm: ShWvRefTm) => ({ src: tm.src, tgt: tm.tgt }))
        : []

      const obj = {
        src: unit.src,
        tgt: tgtText,
        history: historyObj,
      }
      lines.push(JSON.stringify(obj))
    }
    return lines.join('\n')
  }

  private buildHistoryItems(unit: ShWvUnit) {
    if (!unit.ref?.tms) return []
    return [...unit.ref.tms]
      .sort((a, b) => b.ratio - a.ratio)
      .slice(0, 2)
      .map((tm: ShWvRefTm) => ({
        src: tm.src,
        tgt: tm.tgt,
        diff: tm.diff,
      }))
  }

  /**
   * Restore HTML tags (&lt;/&gt; and placeholders) in all units of ShWvData.
   */
  restoreHtmlTags(data: ShWvData): number {
    let count = 0
    for (const unit of data.body.units) {
      const restore = (text: string) => unescapeAngleBrackets(restorePlaceholders(text, unit.placeholders))
      const nextSrc = restore(unit.src ?? '')
      const nextPre = restore(unit.pre ?? '')
      const nextTgt = restore(unit.tgt ?? '')
      const changed = nextSrc !== (unit.src ?? '') || nextPre !== (unit.pre ?? '') || nextTgt !== (unit.tgt ?? '')
      unit.src = nextSrc
      unit.pre = nextPre
      unit.tgt = nextTgt
      if (unit.ref?.tms) {
        for (const tm of unit.ref.tms) {
          tm.src = restore(tm.src ?? '')
          tm.tgt = restore(tm.tgt ?? '')
        }
      }
      unit.placeholders = {}
      if (changed) count++
    }
    return count
  }

  /**
   * Collapse 2 or more consecutive {@N} placeholders into {@*N} in all units of ShWvData.
   */
  minimizeSheepTags(data: ShWvData): number {
    let count = 0
    for (const unit of data.body.units) {
      const nextSrc = minimizeConsecutiveSheepTags(unit.src ?? '')
      const nextPre = minimizeConsecutiveSheepTags(unit.pre ?? '')
      const nextTgt = minimizeConsecutiveSheepTags(unit.tgt ?? '')
      const changed = nextSrc !== (unit.src ?? '') || nextPre !== (unit.pre ?? '') || nextTgt !== (unit.tgt ?? '')
      unit.src = nextSrc
      unit.pre = nextPre
      unit.tgt = nextTgt
      if (unit.ref?.tms) {
        for (const tm of unit.ref.tms) {
          tm.src = minimizeConsecutiveSheepTags(tm.src ?? '')
          tm.tgt = minimizeConsecutiveSheepTags(tm.tgt ?? '')
        }
      }
      if (changed) count++
    }
    return count
  }

  chunkJsonlChunks(data: ShWvData, maxCharsPerChunk: number, requestTarget: 'CHECK' | 'TRANSLATE' | 'PROOF' | 'DIFF' = 'CHECK', options?: ChunkOptions): string[] {
    const chunks: string[] = []
    let currentChunk: string[] = []
    let currentLen = 0

    const opts = options ? createChunkOptions(options) : undefined
    const isToon = opts?.useToon || opts?.format === 'toon'

    if (isToon) {
      const chunks: string[] = []
      let currentItems: any[] = []

      for (const unit of data.body.units) {
        const tgtText = unit.tgt || unit.pre || ''
        const historyObj = this.buildHistoryItems(unit)

        const termsObj = unit.ref?.tb || []

        const obj: any = {}
        obj.idx = unit.idx

        if (opts) {
          if (opts.src) obj.src = unit.src ?? ''
          if (opts.tgt) obj.tgt = tgtText
          if (opts.note) obj.note = unit.note ?? ''
          if (opts.history && historyObj.length > 0) obj.history = historyObj
          if (opts.terms && termsObj.length > 0) obj.terms = termsObj
        } else {
          if (requestTarget === 'TRANSLATE') {
            obj.src = unit.src ?? ''
            obj.note = unit.note ?? ''
          } else if (requestTarget === 'PROOF') {
            obj.tgt = tgtText
          } else {
            obj.src = unit.src ?? ''
            obj.tgt = tgtText
            if (historyObj.length > 0) obj.history = historyObj
          }
        }

        const testItems = [...currentItems, obj]
        const testEncoded = encode(testItems)

        if (testEncoded.length > maxCharsPerChunk && currentItems.length > 0) {
          chunks.push(encode(currentItems))
          currentItems = [obj]
        } else {
          currentItems.push(obj)
        }
      }

      if (currentItems.length > 0) {
        chunks.push(encode(currentItems))
      }

      return chunks
    }

    for (const unit of data.body.units) {
      const tgtText = unit.tgt || unit.pre || ''
      const historyObj = this.buildHistoryItems(unit)

      const termsObj = unit.ref?.tb || []

      const obj: any = {}
      obj.idx = unit.idx
      
      if (opts) {
        if (opts.src) obj.src = unit.src
        if (opts.tgt) obj.tgt = tgtText
        if (opts.note && unit.note) obj.note = unit.note
        if (opts.memo && unit.memo) obj.memo = unit.memo
        if (opts.history && historyObj.length > 0) obj.history = historyObj
        if (opts.terms && termsObj.length > 0) obj.terms = termsObj
      } else {
        if (requestTarget === 'TRANSLATE') {
          obj.src = unit.src
          if (unit.note) obj.note = unit.note
        } else if (requestTarget === 'PROOF') {
          obj.tgt = tgtText
        } else {
          obj.src = unit.src
          obj.tgt = tgtText
          obj.history = historyObj
        }
      }
      const strObj = JSON.stringify(obj)
      const len = strObj.length + 1 // +1 for newline

      if (currentLen + len > maxCharsPerChunk && currentChunk.length > 0) {
        chunks.push(currentChunk.join('\n'))
        currentChunk = []
        currentLen = 0
      }

      currentChunk.push(strObj)
      currentLen += len
    }

    if (currentChunk.length > 0) {
      chunks.push(currentChunk.join('\n'))
    }

    return chunks
  }

  chunkJsonl(data: ShWvData, maxCharsPerLine: number, requestTarget: 'CHECK' | 'TRANSLATE' | 'PROOF' | 'DIFF' = 'CHECK', options?: ChunkOptions): string {
    const chunks = this.chunkJsonlChunks(data, maxCharsPerLine, requestTarget, options)
    return chunks.join('\n')
  }

  chunkJsonlBySimilarityChunks(data: ShWvData, maxCharsPerChunk: number, options?: ChunkOptions): string[] {
    const units = data.body.units
    const unitMap = new Map<number, ShWvUnit>(units.map(u => [u.idx, u]))
    const usedIdxs = new Set<number>()
    const groups: any[][] = []

    const opts = options ? createChunkOptions(options) : undefined

    const formatUnit = (unit: ShWvUnit) => {
      const tgtText = unit.tgt || unit.pre || ''
      const historyObj = this.buildHistoryItems(unit)
      const termsObj = unit.ref?.tb || []

      const obj: any = {}
      obj.idx = unit.idx
      if (opts) {
        if (opts.src) obj.src = unit.src
        if (opts.tgt) obj.tgt = tgtText
        if (opts.note && unit.note) obj.note = unit.note
        if (opts.memo && unit.memo) obj.memo = unit.memo
        if (opts.history && historyObj.length > 0) obj.history = historyObj
        if (opts.terms && termsObj.length > 0) obj.terms = termsObj
      } else {
        obj.src = unit.src
        obj.tgt = tgtText
        obj.history = historyObj
      }
      return obj
    }

    for (const unit of units) {
      if (usedIdxs.has(unit.idx)) continue

      const tempChunk: any[] = []
      
      // 1. Add current unit
      tempChunk.push(formatUnit(unit))
      usedIdxs.add(unit.idx)

      // 2. Add quoted100 items
      if (unit.ref?.quoted100) {
        for (const targetIdx of unit.ref.quoted100) {
          if (!usedIdxs.has(targetIdx)) {
            const targetUnit = unitMap.get(targetIdx)
            if (targetUnit) {
              tempChunk.push(formatUnit(targetUnit))
              usedIdxs.add(targetIdx)
            }
          }
        }
      }

      // 3. Add quoted items with ratio >= 91
      if (unit.ref?.quoted) {
        for (const [targetIdx, ratio] of unit.ref.quoted) {
          if (ratio >= 91 && !usedIdxs.has(targetIdx)) {
            const targetUnit = unitMap.get(targetIdx)
            if (targetUnit) {
              tempChunk.push(formatUnit(targetUnit))
              usedIdxs.add(targetIdx)
            }
          }
        }
      }

      groups.push(tempChunk)
    }

    const isToon = opts?.useToon || opts?.format === 'toon'

    if (isToon) {
      const chunks: string[] = []
      let currentItems: any[] = []

      for (const group of groups) {
        if (group.length === 0) continue

        const testItems = [...currentItems, ...group]
        const testEncoded = encode(testItems)

        if (testEncoded.length > maxCharsPerChunk) {
          if (currentItems.length > 0) {
            chunks.push(encode(currentItems))
            currentItems = []
          }

          for (const item of group) {
            const itemTest = [...currentItems, item]
            const itemEncoded = encode(itemTest)
            if (itemEncoded.length > maxCharsPerChunk && currentItems.length > 0) {
              chunks.push(encode(currentItems))
              currentItems = [item]
            } else {
              currentItems.push(item)
            }
          }
        } else {
          currentItems.push(...group)
        }
      }

      if (currentItems.length > 0) {
        chunks.push(encode(currentItems))
      }

      return chunks
    }

    const chunks: string[] = []
    let currentChunk: string[] = []
    let currentLen = 0

    for (const group of groups) {
      if (group.length === 0) continue
      
      const groupLines = group.map(item => JSON.stringify(item))
      const groupStrLen = groupLines.reduce((acc, l) => acc + l.length + 1, 0)

      if (groupStrLen > maxCharsPerChunk) {
        if (currentChunk.length > 0) {
          chunks.push(currentChunk.join('\n'))
          currentChunk = []
          currentLen = 0
        }
        
        let subChunk: string[] = []
        let subLen = 0
        for (const itemLine of groupLines) {
          const itemLen = itemLine.length + 1
          if (subLen + itemLen > maxCharsPerChunk && subChunk.length > 0) {
            chunks.push(subChunk.join('\n'))
            subChunk = []
            subLen = 0
          }
          subChunk.push(itemLine)
          subLen += itemLen
        }
        if (subChunk.length > 0) {
          chunks.push(subChunk.join('\n'))
        }
      } else {
        if (currentLen + groupStrLen > maxCharsPerChunk && currentChunk.length > 0) {
          chunks.push(currentChunk.join('\n'))
          currentChunk = []
          currentLen = 0
        }
        currentChunk.push(...groupLines)
        currentLen += groupStrLen
      }
    }

    if (currentChunk.length > 0) {
      chunks.push(currentChunk.join('\n'))
    }

    return chunks
  }

  chunkJsonlBySimilarity(data: ShWvData, maxCharsPerChunk: number, options?: ChunkOptions): string {
    return this.chunkJsonlBySimilarityChunks(data, maxCharsPerChunk, options).join('\n')
  }

  updateFromJsonl(data: ShWvData, content: string): ShWvUnit[] {
    const updatedUnits = structuredClone(data.body.units)
    const lines = content.split('\n')

    for (const line of lines) {
      if (line.trim().length === 0) continue
      try {
        const chunk = JSON.parse(line)
        const items = Array.isArray(chunk) ? chunk : [chunk]
        for (const item of items) {
          const unit = updatedUnits.find((u: ShWvUnit) => u.idx === item.index || u.idx === item.idx)
          if (unit) {
            if (item.tgt && item.tgt.trim() !== '') {
              unit.tgt = item.tgt
            } else if (item.src) {
              unit.pre = item.src
            }
          }
        }
      } catch (e) {
        console.error('Failed to parse JSONL line', e)
      }
    }
    return updatedUnits
  }

  /**
   * Advances the workflow step in ShWvData:
   * 1. Moves tgt to pre (if tgt exists).
   * 2. Clears tgt and resets status to 0 for all units.
   * 3. Increments workflow.index by 1.
   * @param data ShWvData
   * @returns previous workflow index
   */
  public advanceWorkflow(data: ShWvData): number {
    const currentIdx = data.meta.workflow?.index ?? 1

    for (const unit of data.body.units) {
      if (unit.tgt && unit.tgt.trim() !== '') {
        unit.pre = unit.tgt
      }
      unit.tgt = ''
      unit.status = 0
    }

    if (!data.meta.workflow) {
      data.meta.workflow = {
        index: 1,
        role: 'Translation',
        name: 'Sheep',
        segmentation: 'line',
      }
    }
    data.meta.workflow.index = currentIdx + 1

    return currentIdx
  }

  // ==========================================
  // Virtual Scope, Mapping & Virtual Merge/Fetch
  // ==========================================

  /**
   * Parses range expressions like "100-500", "1-50, 80-100", "10, 20, 30" into a Set of numbers.
   */
  public parseRangeExpression(rangeExpr: string): Set<number> {
    const indices = new Set<number>()
    const parts = rangeExpr.split(',').map(s => s.trim()).filter(s => s.length > 0)
    for (const part of parts) {
      if (part.includes('-')) {
        const [startStr = '', endStr = ''] = part.split('-').map(s => s.trim())
        const start = parseInt(startStr, 10)
        const end = parseInt(endStr, 10)
        if (!isNaN(start) && !isNaN(end)) {
          const min = Math.min(start, end)
          const max = Math.max(start, end)
          for (let i = min; i <= max; i++) {
            indices.add(i)
          }
        }
      } else {
        const single = parseInt(part, 10)
        if (!isNaN(single)) {
          indices.add(single)
        }
      }
    }
    return indices
  }

  /**
   * Returns scoped units filtered by workflow configuration (range / files).
   * If neither is specified, returns all units.
   */
  public getScopedUnits(data: ShWvData, workflow = data.meta.workflow): ShWvUnit[] {
    if (!workflow || (!workflow.range && !workflow.files)) {
      return data.body.units
    }

    const { range, files } = workflow
    const rangeSet = range ? this.parseRangeExpression(range) : null

    let fileSet: Set<number> | null = null
    if (files) {
      fileSet = new Set<number>()
      const targetFileNames = (Array.isArray(files) ? files : files.split(','))
        .map(f => f.trim().toLowerCase())
        .filter(f => f.length > 0)

      for (const f of data.meta.files || []) {
        if (targetFileNames.includes(f.name.toLowerCase())) {
          for (let i = f.start; i <= f.end; i++) {
            fileSet.add(i)
          }
        }
      }
    }

    return data.body.units.filter(unit => {
      if (rangeSet && fileSet) {
        return rangeSet.has(unit.idx) && fileSet.has(unit.idx)
      }
      if (rangeSet) return rangeSet.has(unit.idx)
      if (fileSet) return fileSet.has(unit.idx)
      return true
    })
  }

  /**
   * Returns 0-based editor line to 1-based unit.idx mapping array for scoped units.
   */
  public getLineToIdxMap(data: ShWvData, workflow = data.meta.workflow): number[] {
    const scopedUnits = this.getScopedUnits(data, workflow)
    return scopedUnits.map(u => u.idx)
  }

  /**
   * Merges partial or external units into ShWvData (Virtual Merge).
   * Matches by unit.idx and updates target, pre, status, note, or memo.
   * @param data Main ShWvData instance to update
   * @param patchUnits Array of units or partial unit updates
   * @returns Array of updated unit indices
   */
  public virtualMerge(data: ShWvData, patchUnits: Array<Partial<ShWvUnit> & { idx: number }>): number[] {
    const unitMap = new Map<number, ShWvUnit>()
    for (const u of data.body.units) {
      unitMap.set(u.idx, u)
    }

    const updatedIndices: number[] = []

    for (const patch of patchUnits) {
      const targetUnit = unitMap.get(patch.idx)
      if (targetUnit) {
        let changed = false
        if (patch.tgt !== undefined && patch.tgt !== targetUnit.tgt) {
          targetUnit.tgt = patch.tgt
          changed = true
        }
        if (patch.pre !== undefined && patch.pre !== targetUnit.pre) {
          targetUnit.pre = patch.pre
          changed = true
        }
        if (patch.status !== undefined && patch.status !== targetUnit.status) {
          targetUnit.status = patch.status
          changed = true
        }
        if (patch.note !== undefined && patch.note !== targetUnit.note) {
          targetUnit.note = patch.note
          changed = true
        }
        if (patch.memo !== undefined && patch.memo !== targetUnit.memo) {
          targetUnit.memo = patch.memo
          changed = true
        }
        if (changed) {
          updatedIndices.push(patch.idx)
        }
      }
    }

    return updatedIndices
  }

  /**
   * Mock implementation for fetching remote/shared unit patches (Virtual Fetch).
   * In future implementations, this will fetch delta/patch data from a remote endpoint or shared storage.
   */
  public async virtualFetch(sourceUri: string): Promise<Array<Partial<ShWvUnit> & { idx: number }>> {
    // Mock / Stub: returns empty array or logs fetch attempt
    console.info(`[ShuttleManager] virtualFetch called for source: ${sourceUri} (mock)`)
    return []
  }

  /**
   * Batch apply Termbase (TB) replacements across units in ShWvData.
   * Prevents collision/double-replacement (especially in CJK characters) using two-phase placeholder replacement:
   * 1. Sort terms in descending order by source text length.
   * 2. Replace term.src with unique indexed placeholder markers (__TB_TERM_{idx}__).
   * 3. Replace placeholder markers with term.tgt candidate.
   *
   * @param data ShWvData dataset to modify
   * @param options Configuration options (targetField: 'tgt' | 'pre', fallbackToSrc: boolean)
   * @returns Number of units updated
   */
  public applyTerms(data: ShWvData, options?: ApplyTermsOptions): number {
    const targetField = options?.targetField ?? 'tgt'
    const fallbackToSrc = options?.fallbackToSrc ?? true
    const matchWholeWord = options?.matchWholeWord ?? true
    let updatedCount = 0

    if (!data?.body?.units) return 0

    const escapeRegExp = (str: string): string => {
      return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    const globalTerms = data.body.terms || []

    for (const unit of data.body.units) {
      // Gather applicable terms for this unit
      const termMap = new Map<string, string>()

      // 1. Add global dataset terms
      for (const t of globalTerms) {
        if (t.src && t.tgt) {
          termMap.set(t.src, t.tgt)
        }
      }

      // 2. Add unit-specific TB matches (prefer unit TB if present)
      if (unit.ref?.tb && unit.ref.tb.length > 0) {
        for (const t of unit.ref.tb) {
          if (t.src && t.tgts && t.tgts.length > 0 && t.tgts[0]) {
            termMap.set(t.src, t.tgts[0])
          }
        }
      }

      if (termMap.size === 0) continue

      // Convert to array and filter out empty strings
      const terms: { src: string; tgt: string }[] = []
      termMap.forEach((tgt, src) => {
        if (src.trim()) {
          terms.push({ src, tgt })
        }
      })

      if (terms.length === 0) continue

      // Step 1: Sort by length descending (longest match first)
      terms.sort((a, b) => b.src.length - a.src.length)

      // Determine base text based on targetField and fallback rules:
      // If targetField === 'tgt': unit.tgt -> unit.pre -> unit.src
      // If targetField === 'pre': unit.pre -> unit.src
      let originalText = unit[targetField] || ''
      if (!originalText && targetField === 'tgt') {
        originalText = unit.pre || ''
      }
      if (!originalText && fallbackToSrc) {
        originalText = unit.src || ''
      }
      if (!originalText) continue

      let currentText = originalText
      const markers: { marker: string; tgt: string }[] = []

      // Step 2: Replace source term with indexed marker
      terms.forEach((term, idx) => {
        let pattern: string
        if (matchWholeWord) {
          const startsWithWord = /^\w/.test(term.src)
          const endsWithWord = /\w$/.test(term.src)
          pattern = `${startsWithWord ? '\\b' : ''}${escapeRegExp(term.src)}${endsWithWord ? '\\b' : ''}`
        } else {
          pattern = escapeRegExp(term.src)
        }

        const reg = new RegExp(pattern, 'g')
        if (reg.test(currentText)) {
          const marker = `__TB_TERM_${idx}__`
          markers.push({ marker, tgt: term.tgt })
          currentText = currentText.replace(new RegExp(pattern, 'g'), marker)
        }
      })

      // Step 3: Replace marker with target term
      if (markers.length > 0) {
        for (const { marker, tgt } of markers) {
          const reg = new RegExp(escapeRegExp(marker), 'g')
          currentText = currentText.replace(reg, tgt)
        }

        if (currentText !== unit[targetField]) {
          unit[targetField] = currentText
          updatedCount++
        }
      }
    }

    return updatedCount
  }


  /**
   * Swap pre and tgt fields across all units in ShWvData.
   * Returns the count of affected units.
   */
  swapPreAndTgt(data: ShWvData): number {
    if (!data?.body?.units) return 0;
    let count = 0;
    for (const unit of data.body.units) {
      const temp = unit.pre || '';
      unit.pre = unit.tgt || '';
      unit.tgt = temp;
      count++;
    }
    return count;
  }

  /**
   * Clear pre or tgt field across all units in ShWvData.
   * Returns the count of cleared units.
   */
  clearField(data: ShWvData, field: 'pre' | 'tgt'): number {
    if (!data?.body?.units) return 0;
    let count = 0;
    for (const unit of data.body.units) {
      if (unit[field]) {
        unit[field] = '';
        count++;
      }
    }
    return count;
  }

  /**
   * Copy field value from one to another across all units.
   * @param overwrite If false, only copy when destination field is empty. Defaults to true.
   */
  copyField(data: ShWvData, from: 'pre' | 'tgt', to: 'pre' | 'tgt', overwrite: boolean = true): number {
    if (!data?.body?.units || from === to) return 0;
    let count = 0;
    for (const unit of data.body.units) {
      const sourceVal = unit[from] || '';
      if (!overwrite && unit[to]) {
        continue;
      }
      if (unit[to] !== sourceVal) {
        unit[to] = sourceVal;
        count++;
      }
    }
    return count;
  }

  // Wrappers
  public getManagedData(type: ManagedDataType, data: ShWvData, maxCharsPerChunk: number = 4000, targetOnly: boolean = false, options?: ChunkOptions): string {
    switch (type) {
      case 'UNITS':
      case 'TMS':
        return JSON.stringify(this.getPairs(data.body.units))
      case 'TBS':
        return JSON.stringify(data.body.terms || [])
      case 'JSONL':
        return this.getJsonlContent(data.body.units)
      case 'JSONL_CHUNKED':
        return this.chunkJsonl(data, maxCharsPerChunk, 'CHECK', options) // Default fallback, but unused outside manager tests without param
      case 'CSV':
        return this.formatCsv(this.getPairs(data.body.units))
      case 'SPLIT_BY_FILE':
        return JSON.stringify(this.splitByFile(data))
      case 'SPLIT_BY_LENGTH':
        return JSON.stringify(this.splitByLength(data, maxCharsPerChunk))
      default:
        return ''
    }
  }
}
