import type {
  ShWvData,
  ShWvUnit,
  TranslationPair,
  ShWvFileInfo,
  ProjectInfo,
  GroomSheetData,
  BellLqaIssueReview,
  MediaMetadata
} from '@sheep-family/types'
import type { SheepShuttle } from '../sheepShuttle.js'

/**
 * Seconds to timestamp string converter (e.g. 83 -> "01:23")
 */
export function formatSecondsToTime(sec: number): string {
  if (isNaN(sec) || sec < 0) return '00:00'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  if (h > 0) {
    const hh = String(h).padStart(2, '0')
    return `${hh}:${mm}:${ss}`
  }
  return `${mm}:${ss}`
}

/**
 * Embed structured extension JSON into a note string (e.g. `@md[[{...}]]`)
 */
export function embedNoteExtension(existingNote: string | undefined, tag: string, payload: unknown): string {
  const jsonStr = JSON.stringify(payload)
  const extStr = `@${tag}[[${jsonStr}]]`
  if (!existingNote || !existingNote.trim()) return extStr

  const regex = new RegExp(`@${tag}\\[\\[.*?\\]\\]`, 's')
  if (regex.test(existingNote)) {
    return existingNote.replace(regex, extStr)
  }
  return `${existingNote.trim()} ${extStr}`
}

/**
 * Extract structured extension payload from a note string
 */
export function extractNoteExtension<T = unknown>(note: string | undefined, tag: string): T | null {
  if (!note) return null
  const regex = new RegExp(`@${tag}\\[\\[(.*?)\\]\\]`, 's')
  const match = note.match(regex)
  if (!match || !match[1]) return null
  try {
    return JSON.parse(match[1]) as T
  } catch {
    return null
  }
}

export class ShuttleConverter {
  private parent: SheepShuttle

  constructor(parent: SheepShuttle) {
    this.parent = parent
  }

  /**
   * Convert TranslationPairs to ShWvData.
   * Performs tag protection (replacing XML tags with {@idx} and storing in placeholders).
   */
  fromUnits(units: TranslationPair[], files: ShWvFileInfo[], projectInfo?: ProjectInfo, segmentation?: string): ShWvData {
    const allUnits: ShWvUnit[] = []

    for (const p of units) {
      let placeholders: Record<number, string> = {}
      const tagMap = new Map<string, number>()
      let counter = 0

      // Protect tags function (reuses placeholder index for identical tags within the unit)
      // Note: MXLIFF / Phrase (Memsource) custom markers like {1>, <1}, {1} are matched FIRST.
      // This prevents greedy matching from <1} to {2> in text like "{1>foo<1}bar{2>baz<2}" which would otherwise swallow middle text ("bar").
      const protectTags = (text: string) => {
        if (!text) return ''
        return text.replace(/(\{\d+(?:>|&gt;)|(?:<|&lt;)\d+\}|\{\d+\}|(?:<|&lt;)\d+(?:>|&gt;)|<(?:"[^"]*"|'[^']*'|[^'">])+>|&lt;[\s\S]*?&gt;)/g, (tagMatch: string) => {
          let idx = tagMap.get(tagMatch)
          if (idx === undefined) {
            idx = counter
            tagMap.set(tagMatch, idx)
            placeholders[idx] = tagMatch
            counter++
          }
          return `{@${idx}}`
        })
      }

      const unit: ShWvUnit = {
        idx: p.idx,
        src: protectTags(p.src),
        pre: '',
        tgt: p.tgt ? protectTags(p.tgt) : '',
        note: p.note,
        isSub: p.isSub,
        status: p.status || 0,
        ref: { tms: [], tb: [], quoted: [], quoted100: [] },
        placeholders
      }
      
      allUnits.push(unit)
    }

    // Determine languages from projectInfo, fallback to 'ja'/'en'
    let sourceLang = 'ja'
    let targetLang = 'en'
    if (projectInfo) {
      if (projectInfo.sourceLanguage) {
        sourceLang = projectInfo.sourceLanguage.split('-')[0]?.toLowerCase() || 'ja'
      }
      if (projectInfo.targetLanguage) {
        targetLang = projectInfo.targetLanguage.split('-')[0]?.toLowerCase() || 'en'
      }
    }

    return {
      define: {
        name: 'SHWV_DATA',
        version: '1.5'
      },
      meta: {
        bilingualPath: '',
        files: files,
        sourceLang,
        targetLang,
        tmFiles: [...this.parent.tmFiles],
        tbFiles: [...this.parent.tbFiles],
        workflow: {
          index: 0,
          role: 'Extract',
          name: 'SheepComb Web',
          segmentation: segmentation || this.parent.segmentation || 'line'
        }
      },
      body: {
        units: allUnits,
        terms: []
      },
      projectInfo
    }
  }

  /**
   * Extract TranslationPair[] and ShWvFileInfo[] from Groom SheetData[].
   */
  extractGroomPairs(sheets: GroomSheetData[]): { units: TranslationPair[]; files: ShWvFileInfo[] } {
    const units: TranslationPair[] = []
    const files: ShWvFileInfo[] = []
    let currentIdx = 1

    for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
      const sheet = sheets[sIdx]
      if (!sheet) continue

      const sheetName = sheet.sheetName || `Sheet${sIdx + 1}`
      const startIdx = currentIdx

      for (let bIdx = 0; bIdx < sheet.blocks.length; bIdx++) {
        const block = sheet.blocks[bIdx]
        if (!block) continue

        const srcLines = block.sourceText ? block.sourceText.split('\n') : ['']
        const tgtLines = block.targetText ? block.targetText.split('\n') : ['']
        const maxLen = Math.max(srcLines.length, tgtLines.length)

        const sectionNote = sheetName && block.sectionName
          ? `${sheetName}-${block.sectionName}`
          : (block.sectionName || sheetName)

        for (let i = 0; i < maxLen; i++) {
          const s = srcLines[i] !== undefined ? srcLines[i]! : ''
          const t = tgtLines[i] !== undefined ? tgtLines[i]! : ''
          units.push({
            idx: currentIdx++,
            src: s,
            tgt: t,
            note: sectionNote
          })
        }
      }

      const endIdx = Math.max(startIdx, currentIdx - 1)
      files.push({
        name: sheetName,
        start: startIdx,
        end: endIdx
      })
    }

    return { units, files }
  }

  /**
   * Convert Groom sheets directly to ShWvData using the fromUnits pipeline.
   */
  fromGroom(sheets: GroomSheetData[], projectInfo?: ProjectInfo): ShWvData {
    const { units, files } = this.extractGroomPairs(sheets)
    const data = this.fromUnits(units, files, projectInfo)
    if (data.meta.workflow) {
      data.meta.workflow.role = 'Alignment'
      data.meta.workflow.name = 'SheepGroom'
    }
    return data
  }

  /**
   * Convert Bell LQA issues to ShWvData, embedding MediaMetadata into note.
   */
  fromBell(issues: BellLqaIssueReview[], folderName: string = 'lqa_issues.json', projectInfo?: ProjectInfo): ShWvData {
    const units: TranslationPair[] = []

    for (let i = 0; i < issues.length; i++) {
      const issue = issues[i]
      if (!issue) continue

      const media: MediaMetadata = {}
      if (issue.snapshot_path) media.img = issue.snapshot_path
      if (typeof issue.timestamp_start === 'number') {
        media.time = formatSecondsToTime(issue.timestamp_start)
      }
      if (typeof issue.timestamp_end === 'number' && typeof issue.timestamp_start === 'number') {
        media.duration = Math.max(0, issue.timestamp_end - issue.timestamp_start)
      }

      // Build readable note prefix from tags/severity
      const noteTags: string[] = []
      if (issue.issue_tag) noteTags.push(`[Tag: ${issue.issue_tag}]`)
      if (issue.severity) noteTags.push(`[Severity: ${issue.severity}]`)
      if (issue.category) noteTags.push(`[Category: ${issue.category}]`)
      const baseNote = noteTags.join(' ')

      // Embed MediaMetadata as @md[[JSON]]
      const noteWithExt = Object.keys(media).length > 0
        ? embedNoteExtension(baseNote, 'md', media)
        : baseNote

      // Status mapping: fixed -> 2, in_progress -> 1, open -> 0
      let status = 0
      if (issue.status === 'fixed') status = 2
      else if (issue.status === 'in_progress') status = 1

      units.push({
        idx: typeof issue.id === 'number' && issue.id > 0 ? issue.id : i + 1,
        src: issue.description || '',
        tgt: issue.comment || '',
        note: noteWithExt,
        status
      })
    }

    const files: ShWvFileInfo[] = [{
      name: folderName,
      start: units.length > 0 ? units[0]!.idx : 1,
      end: units.length > 0 ? units[units.length - 1]!.idx : 1
    }]

    const data = this.fromUnits(units, files, projectInfo)
    if (data.meta.workflow) {
      data.meta.workflow.role = 'LQA Review'
      data.meta.workflow.name = 'SheepBell'
    }
    return data
  }

  /**
   * Load existing ShWvData JSON and set state.
   */
  fromShwvJsonFile(content: string): ShWvData {
    try {
      const data: ShWvData = JSON.parse(content)
      if (data.define?.name !== 'SHWV_DATA') {
        throw new Error('Not a valid ShWvData: missing or incorrect define property')
      }
      return data
    } catch (e) {
      console.error('Failed to parse ShWvData JSON:', e)
      throw new Error('Invalid ShWvData JSON')
    }
  }
}
