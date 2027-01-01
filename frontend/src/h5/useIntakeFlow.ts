import { useEffect, useRef, useState } from 'react'
import { intakeApi } from '../api'
import type {
  IntakeAnalyzeResult,
  IntakeAttachment,
  IntakeAttachmentKind,
  IntakeCommitResult,
  IntakeDraft,
  IntakeLink,
  IntakeVisibility,
  IntakeWarning,
} from '../types'
import {
  INTAKE_TEXT_MAX,
  addFilesToIntake,
  canSubmitIntake,
  clearIntakeState,
  hasFieldErrors,
  loadIntakeState,
  mapIntakeError,
  normalizeCorePoints,
  normalizeDraftForCommit,
  normalizeDraftTags,
  normalizeVisibilityForCommit,
  saveIntakeState,
  validateDraftFields,
  validateNewTag,
  type DraftFieldErrors,
  type IntakeErrorInfo,
} from './intakeValidation'

export const ANALYZE_STAGES = ['读取附件', '提取内容', '生成草稿', '校验'] as const

export interface LocalAttachment {
  key: string
  file: File
  kind: IntakeAttachmentKind
  fileExtension: string
  previewUrl?: string
}

export interface IntakeReview {
  analysisId: string
  status: 'ready' | 'partial' | 'degraded'
  attachments: IntakeAttachment[]
  warnings: IntakeWarning[]
  links: IntakeLink[]
  aiError?: string
}

export type IntakeStage = 'compose' | 'analyzing' | 'review' | 'success'

let fileKeySeq = 0
function nextFileKey() {
  fileKeySeq += 1
  return `att-${Date.now()}-${fileKeySeq}`
}

function createPreview(file: File, kind: IntakeAttachmentKind): string | undefined {
  if (kind !== 'image' || typeof URL === 'undefined') return undefined
  if (typeof URL.createObjectURL !== 'function') return undefined
  try {
    return URL.createObjectURL(file)
  } catch {
    return undefined
  }
}

function revokePreview(url?: string) {
  if (!url || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') {
    return
  }
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* ignore */
  }
}

function toLocalAttachments(
  parsed: Array<{ file: File; kind: IntakeAttachmentKind; fileExtension: string }>,
) {
  return parsed.map<LocalAttachment>((item) => ({
    key: nextFileKey(),
    file: item.file,
    kind: item.kind,
    fileExtension: item.fileExtension,
    previewUrl: createPreview(item.file, item.kind),
  }))
}

export function useIntakeFlow(teams: Array<{ id: string }>) {
  const initialRef = useRef<ReturnType<typeof loadIntakeState> | undefined>(undefined)
  if (initialRef.current === undefined) {
    initialRef.current = loadIntakeState()
  }
  const initial = initialRef.current
  const initialReview =
    initial && (initial.stage === 'review' || initial.stage === 'degraded') && initial.analysisId && initial.draft
      ? initial
      : null

  const [stage, setStage] = useState<IntakeStage>(initialReview ? 'review' : 'compose')
  const [text, setTextState] = useState(initial?.text ?? '')
  const [attachments, setAttachments] = useState<LocalAttachment[]>([])
  const [fileErrors, setFileErrors] = useState<string[]>([])
  const [analyzingStep, setAnalyzingStep] = useState(0)
  const [review, setReview] = useState<IntakeReview | null>(
    initialReview
      ? {
          analysisId: initialReview.analysisId as string,
          status: initialReview.analysisStatus ?? (initialReview.stage === 'degraded' ? 'degraded' : 'ready'),
          attachments: [],
          warnings: initialReview.warnings ?? [],
          links: initialReview.links ?? [],
          aiError: initialReview.aiError,
        }
      : null,
  )
  const [draft, setDraftState] = useState<IntakeDraft>(
    initialReview?.draft ?? {
      title: '',
      summary: '',
      content: '',
      tags: [],
      corePoints: [],
    },
  )
  const [visibility, setVisibilityState] = useState<IntakeVisibility>(
    initial?.visibility ?? { scope: 'private' },
  )
  const [tagInput, setTagInput] = useState('')
  const [tagError, setTagError] = useState('')
  const [fieldErrors, setFieldErrors] = useState<DraftFieldErrors>({})
  const [analyzeError, setAnalyzeError] = useState<IntakeErrorInfo | null>(null)
  const [commitError, setCommitError] = useState<IntakeErrorInfo | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [commitResult, setCommitResult] = useState<IntakeCommitResult | null>(null)
  const [restoredWithoutFiles, setRestoredWithoutFiles] = useState(
    Boolean(initialReview && initialReview.hadAttachments),
  )
  const [hadAttachmentsForReview, setHadAttachmentsForReview] = useState(
    Boolean(initialReview && initialReview.hadAttachments),
  )

  const abortRef = useRef<AbortController | null>(null)
  const lastCommitActionRef = useRef<'draft' | 'submit'>('submit')
  const analyzeTimerRef = useRef<number | null>(null)
  const seqRef = useRef(0)
  const analyzingRef = useRef(false)
  const submittingRef = useRef(false)
  const attachmentsRef = useRef<LocalAttachment[]>([])
  attachmentsRef.current = attachments

  function clearAnalyzeTimer() {
    if (analyzeTimerRef.current != null) {
      window.clearInterval(analyzeTimerRef.current)
      analyzeTimerRef.current = null
    }
  }

  useEffect(() => {
    return () => {
      clearAnalyzeTimer()
      abortRef.current?.abort()
      for (const item of attachmentsRef.current) revokePreview(item.previewUrl)
    }
  }, [])

  useEffect(() => {
    if (stage === 'success') {
      clearIntakeState()
      return
    }
    if (stage === 'analyzing' || !review && stage === 'review') return
    if (stage === 'review' && review) {
      saveIntakeState({
        version: 1,
        text,
        stage: review.status === 'degraded' ? 'degraded' : 'review',
        draft,
        visibility,
        analysisId: review.analysisId,
        analysisStatus: review.status,
        warnings: review.warnings,
        links: review.links,
        aiError: review.aiError,
        hadAttachments:
          review.attachments.some((item) => item.status === 'ok') ||
          hadAttachmentsForReview ||
          restoredWithoutFiles,
      })
      return
    }
    saveIntakeState({
      version: 1,
      text,
      stage: 'compose',
      visibility,
    })
  }, [
    stage,
    text,
    draft,
    visibility,
    review,
    hadAttachmentsForReview,
    restoredWithoutFiles,
  ])

  function setText(value: string) {
    setTextState(Array.from(value).slice(0, INTAKE_TEXT_MAX).join(''))
    if (analyzeError) setAnalyzeError(null)
  }

  function addFiles(list: File[]) {
    if (!list.length) return
    const existing = attachments.map((item) => ({
      fileName: item.file.name,
      fileSize: item.file.size,
      lastModified: item.file.lastModified,
    }))
    const { accepted, errors } = addFilesToIntake(existing, list)
    if (accepted.length) {
      setAttachments((prev) => [...prev, ...toLocalAttachments(accepted)])
      if (analyzeError?.kind === 'all_failed') setAnalyzeError(null)
    }
    setFileErrors(errors)
  }

  function removeFile(key: string) {
    setAttachments((prev) => {
      const target = prev.find((item) => item.key === key)
      if (target) revokePreview(target.previewUrl)
      return prev.filter((item) => item.key !== key)
    })
    setFileErrors([])
  }

  function runAnalyze(
    textValue: string,
    files: LocalAttachment[],
    options: { fromReview?: boolean } = {},
  ) {
    if (analyzingRef.current) return
    const q = textValue.trim()
    if (!canSubmitIntake(textValue, files.length)) {
      if (options.fromReview) {
        setCommitError({
          kind: 'validation',
          message: '请至少保留一项有效内容后再重新整理',
          retryable: false,
          canLogin: false,
        })
      } else if (textValue.length > INTAKE_TEXT_MAX) {
        setAnalyzeError({
          kind: 'validation',
          message: `文字内容不能超过 ${INTAKE_TEXT_MAX} 字`,
          retryable: true,
          canLogin: false,
        })
      }
      return
    }
    analyzingRef.current = true
    const seq = ++seqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    clearAnalyzeTimer()
    setAnalyzeError(null)
    setCommitError(null)
    setFieldErrors({})
    setAnalyzingStep(0)
    setStage('analyzing')
    analyzeTimerRef.current = window.setInterval(() => {
      setAnalyzingStep((prev) => Math.min(prev + 1, ANALYZE_STAGES.length - 1))
    }, 900)

    const form = new FormData()
    if (q) form.append('text', q)
    for (const item of files) {
      form.append('files', item.file, item.file.name)
    }

    intakeApi
      .analyze(form, controller.signal)
      .then((result: IntakeAnalyzeResult) => {
        if (seq !== seqRef.current) return
        clearAnalyzeTimer()
        analyzingRef.current = false
        abortRef.current = null
        setReview({
          analysisId: result.analysisId,
          status: result.status,
          attachments: result.attachments ?? [],
          warnings: result.warnings ?? [],
          links: result.links ?? [],
          aiError: result.aiError,
        })
        setDraftState({
          title: result.draft?.title ?? '',
          summary: result.draft?.summary ?? '',
          content: result.draft?.content ?? '',
          tags: normalizeDraftTags(result.draft?.tags ?? []),
          corePoints: normalizeCorePoints(result.draft?.corePoints),
        })
        setTagInput('')
        setTagError('')
        setFieldErrors({})
        setCommitError(null)
        setAnalyzeError(null)
        setRestoredWithoutFiles(false)
        setHadAttachmentsForReview((result.attachments ?? []).length > 0)
        setStage('review')
      })
      .catch((err: unknown) => {
        if (seq !== seqRef.current) return
        clearAnalyzeTimer()
        analyzingRef.current = false
        abortRef.current = null
        if (controller.signal.aborted) return
        const info = mapIntakeError(err, 'analyze')
        if (options.fromReview) {
          setCommitError(info)
          setStage('review')
        } else {
          setAnalyzeError(info)
          setStage('compose')
        }
      })
  }

  function analyze() {
    if (analyzeError) setAnalyzeError(null)
    runAnalyze(text, attachments)
  }

  function cancelAnalyze() {
    if (!analyzingRef.current) return
    seqRef.current += 1
    analyzingRef.current = false
    clearAnalyzeTimer()
    abortRef.current?.abort()
    abortRef.current = null
    setAnalyzeError(null)
    setStage('compose')
  }

  function setDraft(patch: Partial<IntakeDraft>) {
    setDraftState((prev) => ({ ...prev, ...patch }))
    setFieldErrors((prev) => {
      const next = { ...prev }
      if ('title' in patch) next.title = undefined
      if ('summary' in patch) next.summary = undefined
      if ('content' in patch) next.content = undefined
      if ('tags' in patch) next.tags = undefined
      if ('corePoints' in patch) next.corePoints = undefined
      return next
    })
  }

  function addTag() {
    const result = validateNewTag(tagInput, draft.tags)
    if (!result.ok) {
      setTagError(result.message)
      return
    }
    setDraftState((prev) => ({ ...prev, tags: [...prev.tags, result.tag] }))
    setTagInput('')
    setTagError('')
    if (fieldErrors.tags) setFieldErrors((prev) => ({ ...prev, tags: undefined }))
  }

  function removeTag(tag: string) {
    setDraftState((prev) => ({ ...prev, tags: prev.tags.filter((item) => item !== tag) }))
    setTagError('')
  }

  function setVisibility(next: IntakeVisibility) {
    setVisibilityState(next)
    if (fieldErrors.visibility) setFieldErrors((prev) => ({ ...prev, visibility: undefined }))
  }

  function commit(action: 'draft' | 'submit') {
    if (!review) return
    if (submittingRef.current || analyzingRef.current) return
    const errors = validateDraftFields(draft, visibility, teams)
    setFieldErrors(errors)
    if (hasFieldErrors(errors)) return
    submittingRef.current = true
    lastCommitActionRef.current = action
    setSubmitting(true)
    setCommitError(null)
    const payloadDraft = normalizeDraftForCommit(draft)
    const payloadVisibility = normalizeVisibilityForCommit(visibility, teams)
    intakeApi
      .commit({
        analysisId: review.analysisId,
        draft: payloadDraft,
        visibility: payloadVisibility,
        action,
      })
      .then((result) => {
        submittingRef.current = false
        setSubmitting(false)
        clearIntakeState()
        for (const item of attachmentsRef.current) revokePreview(item.previewUrl)
        setAttachments([])
        setDraftState(payloadDraft)
        setCommitResult(result)
        setStage('success')
      })
      .catch((err: unknown) => {
        submittingRef.current = false
        setSubmitting(false)
        setCommitError(mapIntakeError(err, 'commit'))
      })
  }

  function retryCommit() {
    if (!commitError?.retryable || commitError.kind === 'expired') return
    commit(lastCommitActionRef.current)
  }

  function goBackToCompose() {
    if (analyzingRef.current || submittingRef.current) return
    setStage('compose')
    setReview(null)
    setCommitError(null)
    setFieldErrors({})
    setTagError('')
    setHadAttachmentsForReview(false)
  }

  function reanalyzeFromReview() {
    setCommitError(null)
    setFieldErrors({})
    const files = attachmentsRef.current
    if (restoredWithoutFiles && files.length === 0 && hadAttachmentsForReview) {
      setStage('compose')
      setReview(null)
      setAnalyzeError({
        kind: 'validation',
        message: '附件需重新选择，请添加附件后重新整理',
        retryable: true,
        canLogin: false,
      })
      return
    }
    runAnalyze(text, files, { fromReview: true })
  }

  function removeFailedAndReanalyze() {
    if (!review || submittingRef.current) return
    const local = attachmentsRef.current
    const server = review.attachments
    if (local.length !== server.length) {
      // 刷新恢复后没有本地 File 对象，回到填写态重新选择附件
      setStage('compose')
      setReview(null)
      setAnalyzeError({
        kind: 'validation',
        message: '附件需重新选择，请移除并重新选择失败附件后再整理',
        retryable: true,
        canLogin: false,
      })
      return
    }
    const remaining: LocalAttachment[] = []
    local.forEach((item, index) => {
      if (server[index]?.status === 'failed') revokePreview(item.previewUrl)
      else remaining.push(item)
    })
    setAttachments(remaining)
    runAnalyze(text, remaining, { fromReview: true })
  }

  function continueIntake() {
    seqRef.current += 1
    clearAnalyzeTimer()
    abortRef.current?.abort()
    abortRef.current = null
    analyzingRef.current = false
    submittingRef.current = false
    for (const item of attachmentsRef.current) revokePreview(item.previewUrl)
    setAttachments([])
    setTextState('')
    setFileErrors([])
    setAnalyzingStep(0)
    setReview(null)
    setDraftState({ title: '', summary: '', content: '', tags: [], corePoints: [] })
    setVisibilityState({ scope: 'private' })
    setTagInput('')
    setTagError('')
    setFieldErrors({})
    setAnalyzeError(null)
    setCommitError(null)
    setSubmitting(false)
    setCommitResult(null)
    setRestoredWithoutFiles(false)
    setHadAttachmentsForReview(false)
    clearIntakeState()
    setStage('compose')
  }

  return {
    stage,
    text,
    setText,
    attachments,
    fileErrors,
    analyzingStep,
    analyzeError,
    review,
    draft,
    setDraft,
    visibility,
    setVisibility,
    tagInput,
    setTagInput,
    tagError,
    setTagError,
    addTag,
    removeTag,
    fieldErrors,
    setFieldErrors,
    commitError,
    submitting,
    commitResult,
    restoredWithoutFiles,
    hadAttachmentsForReview,
    submitDisabled: !canSubmitIntake(text, attachments.length),
    canSaveAndSubmit: Boolean(review),
    addFiles,
    removeFile,
    analyze,
    cancelAnalyze,
    commit,
    retryCommit,
    goBackToCompose,
    reanalyzeFromReview,
    removeFailedAndReanalyze,
    continueIntake,
  }
}
