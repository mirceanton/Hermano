import { escapeDeceptive, escapeDeceptiveProse, type HitlQuestion, type HitlRequest, type HitlSignIn, type HitlTool, type SignInRequestPart } from "@hermano/shared"
import { ToolArgs } from "@/components/tool-args"
import { toolLabel } from "@/lib/format"

/** The link an MCP server asked to open to sign in, with the server that asked. Only found in old conversations. */
export function SignInLink({ signIn }: { signIn: HitlSignIn }) {
  return (
    <div className="flex flex-col gap-1">
      <div>
        <code>{signIn.server || "An MCP server"}</code> asked for a sign-in{signIn.message ? `: ${signIn.message}` : ""}
      </div>
      <a href={signIn.url} target="_blank" rel="noopener noreferrer" className="break-all underline decoration-input underline-offset-[3px] hover:decoration-current">
        {signIn.url}
      </a>
    </div>
  )
}

export function ToolCallSummary({ tool }: { tool: HitlTool }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="font-medium">
        <code className="break-all">{toolLabel(escapeDeceptive(tool.name)) || "unknown tool"}</code>
      </div>
      <ToolArgs args={tool.args} />
      {tool.signIn && <SignInLink signIn={tool.signIn} />}
    </div>
  )
}

function QuestionSummary({ question }: { question: HitlQuestion }) {
  return (
    <div className="break-words whitespace-pre-wrap">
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
          <div className="text-muted-foreground">Approval needed{request.askedBy ? ` from ${request.askedBy}` : ""}</div>
          {request.hint && <p className="text-muted-foreground">{request.hint}</p>}
          {request.tools.map((tool) => (
            <ToolCallSummary key={tool.id} tool={tool} />
          ))}
        </div>
      )
    case "question_request":
      return (
        <div className="flex flex-col gap-2">
          <div className="text-muted-foreground">
            Question{request.questions.length > 1 ? "s" : ""}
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
          <div className="text-muted-foreground">Sign-in requested</div>
          <SignInLink signIn={request} />
        </div>
      )
  }
}
