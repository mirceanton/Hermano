import { escapeDeceptiveProse, type HitlDecision, type HitlQuestion, type HitlRequestPart, type HitlTool } from "@hermano/shared"
import { Check, X } from "lucide-react"
import { useId, useState, type ReactNode } from "react"
import { SignInLink, ToolCallSummary } from "@/components/hitl-request"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useSubmitDecision } from "@/lib/queries"
import { cn } from "@/lib/utils"

type ToolChoice = { approved: boolean; reason: string }

function ApprovalForm({ tools, onSubmit, pending }: { tools: HitlTool[]; onSubmit: (decision: HitlDecision) => void; pending: boolean }) {
  const [choices, setChoices] = useState<Record<string, ToolChoice>>({})
  const complete = tools.every((tool) => choices[tool.id] !== undefined)

  function choose(id: string, choice: ToolChoice) {
    setChoices((current) => ({ ...current, [id]: choice }))
  }

  return (
    <>
      {tools.map((tool) => {
        const choice = choices[tool.id]
        return (
          <div key={tool.id} className="flex flex-col gap-2 rounded-lg border p-3">
            <ToolCallSummary tool={tool} />
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={choice?.approved === true ? "default" : "outline"}
                aria-pressed={choice?.approved === true}
                disabled={pending}
                onClick={() => choose(tool.id, { approved: true, reason: "" })}
              >
                <Check className="size-4" /> Approve
              </Button>
              <Button
                type="button"
                size="sm"
                variant={choice?.approved === false ? "destructive" : "outline"}
                aria-pressed={choice?.approved === false}
                disabled={pending}
                onClick={() => choose(tool.id, { approved: false, reason: choice?.reason ?? "" })}
              >
                <X className="size-4" /> Reject
              </Button>
            </div>
            {choice?.approved === false && (
              <Input
                aria-label={`Why reject ${tool.name}? (optional)`}
                placeholder="Reason (optional)"
                value={choice.reason}
                disabled={pending}
                onChange={(e) => choose(tool.id, { approved: false, reason: e.target.value })}
              />
            )}
          </div>
        )
      })}
      <SubmitButton
        disabled={!complete || pending}
        onClick={() =>
          onSubmit({
            type: "tool_approval",
            decisions: tools.map((tool) => {
              const { approved, reason } = choices[tool.id]!
              return { id: tool.id, approved, ...(!approved && reason.trim() ? { reason: reason.trim() } : {}) }
            }),
          })
        }
      >
        {complete ? "Submit decisions" : "Decide every tool call to submit"}
      </SubmitButton>
    </>
  )
}

function QuestionField({ question, picks, onChange, disabled }: { question: HitlQuestion; picks: string[]; onChange: (picks: string[]) => void; disabled: boolean }) {
  const name = useId()
  if (question.choices.length === 0) {
    return <Input aria-label={escapeDeceptiveProse(question.question)} value={picks[0] ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value.trim() ? [e.target.value] : [])} />
  }
  return (
    <div className="flex flex-col gap-1">
      {question.choices.map((choice) => {
        const checked = picks.includes(choice)
        return (
          <label key={choice} className="flex items-center gap-2 text-sm">
            <input
              type={question.multiple ? "checkbox" : "radio"}
              name={name}
              checked={checked}
              disabled={disabled}
              onChange={() => onChange(question.multiple ? (checked ? picks.filter((p) => p !== choice) : [...picks, choice]) : [choice])}
            />
            <span className="min-w-0 break-words whitespace-pre-wrap">{escapeDeceptiveProse(choice)}</span>
          </label>
        )
      })}
    </div>
  )
}

function QuestionForm({ id, questions, onSubmit, pending }: { id: string; questions: HitlQuestion[]; onSubmit: (decision: HitlDecision) => void; pending: boolean }) {
  const [answers, setAnswers] = useState<string[][]>(() => questions.map(() => []))
  const complete = answers.every((picks) => picks.length > 0)

  return (
    <>
      {questions.map((question, i) => (
        <div key={i} className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="text-sm font-medium break-words whitespace-pre-wrap">{escapeDeceptiveProse(question.question)}</div>
          <QuestionField
            question={question}
            picks={answers[i]!}
            disabled={pending}
            onChange={(picks) => setAnswers((current) => current.map((existing, j) => (j === i ? picks : existing)))}
          />
        </div>
      ))}
      <SubmitButton disabled={!complete || pending} onClick={() => onSubmit({ type: "ask_user", id, answers })}>
        {complete ? "Send answers" : "Answer every question to send"}
      </SubmitButton>
    </>
  )
}

function SubmitButton({ children, disabled, onClick }: { children: ReactNode; disabled: boolean; onClick: () => void }) {
  return (
    <Button type="button" className="self-start" disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  )
}

/**
 * Where you answer the structured request an agent is waiting on — Approve /
 * Reject for each tool call, an answer to each question, or Continue / Decline
 * for a sign-in link. Nothing can be submitted until the answer is complete;
 * if the agent turns the answer down, its error shows and the request stays.
 */
export function HitlRequestForm({ delegationId, request }: { delegationId: number; request: HitlRequestPart }) {
  const submit = useSubmitDecision(delegationId)
  const send = (decision: HitlDecision) => submit.mutate(decision)

  return (
    <div className={cn("mt-6 flex flex-col gap-3 rounded-xl border border-primary/50 p-3")}>
      <div className="text-sm font-medium">The agent is waiting for your {request.type === "question_request" ? "answer" : "decision"}</div>
      {request.type === "approval_request" && <ApprovalForm tools={request.tools} onSubmit={send} pending={submit.isPending} />}
      {request.type === "question_request" && <QuestionForm id={request.id} questions={request.questions} onSubmit={send} pending={submit.isPending} />}
      {request.type === "sign_in_request" && (
        <>
          <SignInLink signIn={request} />
          <p className="text-xs text-muted-foreground">Open the link and finish signing in there, then continue.</p>
          <div className="flex gap-2">
            <Button type="button" disabled={submit.isPending} onClick={() => send({ type: "sign_in", action: "continue" })}>
              Continue
            </Button>
            <Button type="button" variant="outline" disabled={submit.isPending} onClick={() => send({ type: "sign_in", action: "decline" })}>
              Decline
            </Button>
          </div>
        </>
      )}
      {submit.isError && <p className="text-sm text-destructive">{submit.error.message}</p>}
    </div>
  )
}
