import { escapeDeceptive, escapeDeceptiveProse, type HitlQuestion, type HitlRequest, type HitlSignIn, type HitlTool, type SignInRequestPart } from "@hermano/shared"
import { ExternalLink, KeyRound, ShieldQuestion } from "lucide-react"
import { ToolArgs } from "@/components/tool-args"

/** The link an MCP server asked to open to sign in, with the server that asked. Only found in old conversations. */
export function SignInLink({ signIn }: { signIn: HitlSignIn }) {
  return (
    <div className="flex flex-col gap-1 text-sm">
      <div>
        <code>{signIn.server || "An MCP server"}</code> asked for a sign-in{signIn.message ? `: ${signIn.message}` : ""}
      </div>
      <a href={signIn.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 break-all text-primary underline-offset-4 hover:underline">
        <ExternalLink className="size-3.5 shrink-0" /> {signIn.url}
      </a>
    </div>
  )
}

export function ToolCallSummary({ tool }: { tool: HitlTool }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="text-sm font-medium">
        <code className="break-all">{escapeDeceptive(tool.name) || "unknown tool"}</code>
      </div>
      <ToolArgs args={tool.args} />
      {tool.signIn && <SignInLink signIn={tool.signIn} />}
    </div>
  )
}

function QuestionSummary({ question }: { question: HitlQuestion }) {
  return (
    <div className="text-sm break-words whitespace-pre-wrap">
      {escapeDeceptiveProse(question.question)}
      {question.choices.length > 0 && <span className="text-muted-foreground"> ({question.choices.map(escapeDeceptiveProse).join(" / ")})</span>}
    </div>
  )
}

/** What the agent asked, as it reads in the conversation (what is still open is answered in the forms below it). */
export function HitlRequestSummary({ request }: { request: HitlRequest | SignInRequestPart }) {
  switch (request.type) {
    case "approval_request":
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground uppercase">
            <ShieldQuestion className="size-3" /> Approval needed{request.askedBy ? ` from ${request.askedBy}` : ""}
          </div>
          {request.hint && <p className="text-sm text-muted-foreground">{request.hint}</p>}
          {request.tools.map((tool) => (
            <ToolCallSummary key={tool.id} tool={tool} />
          ))}
        </div>
      )
    case "question_request":
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground uppercase">
            <ShieldQuestion className="size-3" /> Question{request.questions.length > 1 ? "s" : ""}
            {request.askedBy ? ` from ${request.askedBy}` : ""}
          </div>
          {request.questions.map((question, i) => (
            <QuestionSummary key={i} question={question} />
          ))}
        </div>
      )
    case "sign_in_request":
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground uppercase">
            <KeyRound className="size-3" /> Sign-in requested
          </div>
          <SignInLink signIn={request} />
        </div>
      )
  }
}
