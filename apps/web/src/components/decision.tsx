import { escapeDeceptiveProse, type HitlDecision, type HitlQuestion, type HitlRequest, type HitlTool, type HitlToolDecision } from "@hermano/shared"
import { useQueryClient } from "@tanstack/react-query"
import { useId, useRef, useState, type ReactNode } from "react"
import { exactToolLabel, ToolCallBox } from "@/components/tool-call-box"
import { Button } from "@/components/ui/button"
import { OptionRow } from "@/components/ui/option-row"
import { Textarea } from "@/components/ui/textarea"
import { useSubmitDecision } from "@/lib/queries"

interface FormProps {
  onSubmit: (decision: HitlDecision) => void
  disabled: boolean
  error: ReactNode
  extra: ReactNode
}

function Actions({ children, extra }: { children: ReactNode; extra: ReactNode }) {
  return (
    <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
      {children}
      {extra && <div className="ml-auto">{extra}</div>}
    </div>
  )
}

function decisionOn(tool: HitlTool, approved: boolean, reason = ""): HitlToolDecision {
  return { id: tool.id, approved, ...(!approved && reason.trim() ? { reason: reason.trim() } : {}) }
}

function ReasonField({ value, onChange, disabled }: { value: string; onChange: (reason: string) => void; disabled: boolean }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="font-medium">
        Why not? The agent reads this and looks for another way.
      </label>
      <Textarea id={id} className="min-h-0" rows={1} placeholder="Optional" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </div>
  )
}

function SingleApproval({ tool, onSubmit, disabled, error, extra }: FormProps & { tool: HitlTool }) {
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState("")
  const form = useRef<HTMLDivElement>(null)
  const label = exactToolLabel(tool)

  /** The buttons change places with others, so the focus goes to what comes next. */
  function show(reject: boolean) {
    setRejecting(reject)
    requestAnimationFrame(() => form.current?.querySelector<HTMLElement>(reject ? "textarea" : "[data-reject]")?.focus())
  }

  return (
    <div ref={form} className="flex flex-1 flex-col gap-2.5">
      <ToolCallBox tool={tool} />
      {rejecting && <ReasonField value={reason} onChange={setReason} disabled={disabled} />}
      {error}
      {rejecting ? (
        <Actions extra={extra}>
          <Button disabled={disabled} aria-label={`Reject this call: ${label}`} onClick={() => onSubmit({ type: "tool_approval", decisions: [decisionOn(tool, false, reason)] })}>
            Reject this call
          </Button>
          <Button variant="outline" disabled={disabled} onClick={() => show(false)}>
            Go back
          </Button>
        </Actions>
      ) : (
        <Actions extra={extra}>
          <Button disabled={disabled} aria-label={`Approve: ${label}`} onClick={() => onSubmit({ type: "tool_approval", decisions: [decisionOn(tool, true)] })}>
            Approve
          </Button>
          <Button data-reject variant="outline" disabled={disabled} aria-label={`Reject…: ${label}`} onClick={() => show(true)}>
            Reject…
          </Button>
        </Actions>
      )}
    </div>
  )
}

/** Several calls of one turn. The server takes the decisions on them only together. */
function SeveralApprovals({ tools, onSubmit, disabled, error, extra }: FormProps & { tools: HitlTool[] }) {
  const [choices, setChoices] = useState<Record<string, { approved: boolean; reason: string }>>({})
  const complete = tools.every((tool) => choices[tool.id])
  const anyRejected = Object.values(choices).some((choice) => !choice.approved)
  const choose = (id: string, approved: boolean, reason = "") => setChoices((current) => ({ ...current, [id]: { approved, reason } }))

  return (
    <>
      {tools.map((tool, i) => {
        const choice = choices[tool.id]
        return (
          <div key={tool.id} role="group" aria-label={`Call ${i + 1} of ${tools.length}: ${exactToolLabel(tool)}`} className="flex flex-col gap-2">
            <ToolCallBox tool={tool} />
            <div className="flex gap-2">
              <Button size="sm" variant={choice?.approved === true ? "default" : "outline"} aria-pressed={choice?.approved === true} disabled={disabled} onClick={() => choose(tool.id, true)}>
                Approve
              </Button>
              <Button size="sm" variant={choice?.approved === false ? "default" : "outline"} aria-pressed={choice?.approved === false} disabled={disabled} onClick={() => choose(tool.id, false, choice?.reason)}>
                Reject
              </Button>
            </div>
            {choice?.approved === false && <ReasonField value={choice.reason} onChange={(reason) => choose(tool.id, false, reason)} disabled={disabled} />}
          </div>
        )
      })}
      {error}
      <Actions extra={extra}>
        <Button
          disabled={disabled || !complete}
          onClick={() => onSubmit({ type: "tool_approval", decisions: tools.map((tool) => decisionOn(tool, choices[tool.id]!.approved, choices[tool.id]!.reason)) })}
        >
          Send decisions
        </Button>
        {!anyRejected && (
          <Button variant="outline" disabled={disabled} onClick={() => onSubmit({ type: "tool_approval", decisions: tools.map((tool) => decisionOn(tool, true)) })}>
            Approve all {tools.length}
          </Button>
        )}
      </Actions>
    </>
  )
}

function QuestionField({ question, picks, onChange, disabled }: { question: HitlQuestion; picks: string[]; onChange: (picks: string[]) => void; disabled: boolean }) {
  const id = useId()
  const text = escapeDeceptiveProse(question.question)
  if (question.choices.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <label htmlFor={id} className="font-semibold break-words whitespace-pre-wrap">
          {text}
        </label>
        <Textarea id={id} className="min-h-0" rows={2} value={picks[0] ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value.trim() ? [e.target.value] : [])} />
      </div>
    )
  }
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
      <legend className="mb-2 font-semibold break-words whitespace-pre-wrap">{text}</legend>
      {question.choices.map((choice) => {
        const checked = picks.includes(choice)
        return (
          <OptionRow
            key={choice}
            type={question.multiple ? "checkbox" : "radio"}
            name={id}
            checked={checked}
            onChange={() => onChange(question.multiple ? (checked ? picks.filter((pick) => pick !== choice) : [...picks, choice]) : [choice])}
          >
            {escapeDeceptiveProse(choice)}
          </OptionRow>
        )
      })}
    </fieldset>
  )
}

function Questions({ id, questions, onSubmit, disabled, error, extra }: FormProps & { id: string; questions: HitlQuestion[] }) {
  const [answers, setAnswers] = useState<string[][]>(() => questions.map(() => []))
  return (
    <>
      {questions.map((question, i) => (
        <QuestionField
          key={i}
          question={question}
          picks={answers[i]!}
          disabled={disabled}
          onChange={(picks) => setAnswers((current) => current.map((existing, j) => (j === i ? picks : existing)))}
        />
      ))}
      {error}
      <Actions extra={extra}>
        <Button disabled={disabled || answers.some((picks) => picks.length === 0)} onClick={() => onSubmit({ type: "ask_user", id, answers })}>
          {questions.length > 1 ? "Send answers" : "Send answer"}
        </Button>
      </Actions>
    </>
  )
}

/** One request. Once its answer is accepted it stays locked until the refreshed data takes it away. */
function RequestForm({ delegationId, request, onAnswered, onFailed, extra }: { delegationId: number; request: HitlRequest; onAnswered: (() => void) | undefined; onFailed: ((error: Error) => void) | undefined; extra: ReactNode }) {
  const queryClient = useQueryClient()
  const submit = useSubmitDecision(delegationId)

  // The promise settles even if the request is gone from the page by then, unlike the callbacks of mutate().
  function send(decision: HitlDecision) {
    submit.mutateAsync(decision).then(
      () => onAnswered?.(),
      (error: Error) => {
        onFailed?.(error)
        // Somebody else may have answered.
        void queryClient.invalidateQueries({ queryKey: ["alerts"] })
        void queryClient.invalidateQueries({ queryKey: ["delegations"] })
      },
    )
  }

  const form: FormProps = {
    onSubmit: send,
    disabled: submit.isPending || submit.isSuccess,
    error: submit.isError && (
      <p role="alert" className="break-words text-critical">
        {submit.error.message}
      </p>
    ),
    extra,
  }
  return (
    <div className="flex flex-1 flex-col gap-2.5">
      {request.askedBy && <p className="text-muted-foreground">Asked by {escapeDeceptiveProse(request.askedBy)}</p>}
      {request.type === "approval_request" && request.hint && <p className="break-words whitespace-pre-wrap text-muted-foreground">{escapeDeceptiveProse(request.hint)}</p>}
      {request.type === "question_request" ? (
        <Questions id={request.id} questions={request.questions} {...form} />
      ) : request.tools.length === 1 ? (
        <SingleApproval tool={request.tools[0]!} {...form} />
      ) : (
        <SeveralApprovals tools={request.tools} {...form} />
      )}
    </div>
  )
}

function requestKey(request: HitlRequest): string {
  return request.type === "question_request" ? request.id : request.tools.map((tool) => tool.id).join(" ")
}

/**
 * Everything a person needs to answer the agent: tool calls to approve or reject, questions to answer. Each request
 * is answered on its own. `extra` is put at the end of the last row of buttons. `onFailed` is told why an answer
 * wasn't accepted, for where the request may disappear along with the message shown here.
 */
export function Decision({ delegationId, requests, onAnswered, onFailed, extra }: { delegationId: number; requests: HitlRequest[]; onAnswered?: () => void; onFailed?: (error: Error) => void; extra?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col gap-3">
      {requests.length > 1 && <p className="text-muted-foreground">The agent continues once all {requests.length} requests are answered.</p>}
      {requests.map((request, i) => (
        <div key={requestKey(request)} className={requests.length > 1 ? "flex flex-col border-t pt-3 last:flex-1" : "flex flex-1 flex-col"}>
          <RequestForm delegationId={delegationId} request={request} onAnswered={onAnswered} onFailed={onFailed} extra={i === requests.length - 1 ? extra : undefined} />
        </div>
      ))}
    </div>
  )
}
