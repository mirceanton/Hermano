import type { SettingsUpdateInput } from "@hermano/shared"
import { useId, useState, type ComponentProps, type FormEvent, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Panel, PanelTitle } from "@/components/ui/panel"
import { useUpdateSettings } from "@/lib/queries"

/** Saves a section's settings and knows whether what the section shows is what was last saved. */
export function useSettingsForm() {
  const { mutate, isPending, error, reset } = useUpdateSettings()
  const [saved, setSaved] = useState(false)
  return {
    isPending,
    error,
    saved,
    save(patch: SettingsUpdateInput, onSaved?: () => void) {
      setSaved(false)
      mutate(patch, {
        onSuccess: () => {
          setSaved(true)
          onSaved?.()
        },
      })
    },
    /** To be called on every change of a field. */
    changed() {
      setSaved(false)
      reset()
    },
  }
}

interface SettingsSectionProps {
  title: string
  description: ReactNode
  form: ReturnType<typeof useSettingsForm>
  onSubmit: () => void
  /** Nothing in the section can be changed. */
  locked?: boolean
  /** Buttons after "Save". */
  actions?: ReactNode
  children: ReactNode
}

export function SettingsSection({ title, description, form, onSubmit, locked = false, actions, children }: SettingsSectionProps) {
  const id = useId()
  return (
    <Panel aria-labelledby={id}>
      <PanelTitle id={id}>{title}</PanelTitle>
      <p className="max-w-[80ch] text-muted-foreground">{description}</p>
      <form
        aria-labelledby={id}
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault()
          onSubmit()
        }}
        className="mt-3 flex max-w-3xl flex-col gap-3"
      >
        {children}
        {form.error && (
          <p role="alert" className="break-words text-critical">
            {form.error.message}
          </p>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={form.isPending || locked}>
            Save
          </Button>
          {actions}
          <span role="status" className="text-success">
            {form.saved && "Saved"}
          </span>
        </div>
      </form>
    </Panel>
  )
}

function EnvCaption({ envVar }: { envVar: string }) {
  return (
    <>
      Set by <code className="text-xs text-foreground">{envVar}</code>, so it can't be changed here.
    </>
  )
}

export function Caption({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="text-[13px] text-muted-foreground">
      {children}
    </p>
  )
}

export function LockedCaption({ envVar }: { envVar: string }) {
  return (
    <Caption>
      <EnvCaption envVar={envVar} />
    </Caption>
  )
}

interface FieldProps extends Omit<ComponentProps<"input">, "id" | "onChange"> {
  label: string
  /** The variable that sets the field, if one does. */
  lockedBy?: string | undefined
  caption?: ReactNode
  problem?: string | undefined
  onChange: (value: string) => void
  /** Next to the input. */
  action?: ReactNode
}

/** A labelled input with what there is to say about it below. */
export function Field({ label, lockedBy, caption, problem, onChange, action, ...input }: FieldProps) {
  const id = useId()
  const note = lockedBy ? <EnvCaption envVar={lockedBy} /> : caption
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <div className="flex items-center gap-3">
        <Input
          {...input}
          id={id}
          disabled={lockedBy !== undefined}
          aria-invalid={problem ? true : undefined}
          aria-describedby={[problem && `${id}-problem`, note && `${id}-note`].filter(Boolean).join(" ") || undefined}
          onChange={(e) => onChange(e.target.value)}
        />
        {action}
      </div>
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-[13px] text-critical">
          {problem}
        </p>
      )}
      {note && <Caption id={`${id}-note`}>{note}</Caption>}
    </div>
  )
}

/** What was entered for a secret, whose saved value is never shown. */
export interface SecretInput {
  value: string
  clearing: boolean
}

export const NO_SECRET_INPUT: SecretInput = { value: "", clearing: false }

/** What to save for a secret: null clears it, undefined keeps it. */
export function secretPatch({ value, clearing }: SecretInput): string | null | undefined {
  if (clearing) return null
  return value || undefined
}

export function SecretField({ label, isSet, lockedBy, input, onChange }: {
  label: string
  isSet: boolean
  lockedBy: string | undefined
  input: SecretInput
  onChange: (input: SecretInput) => void
}) {
  return (
    <Field
      label={label}
      type="password"
      autoComplete="off"
      lockedBy={lockedBy}
      value={input.value}
      placeholder={isSet && !input.clearing ? "•••••••• (configured, leave blank to keep)" : "Not set"}
      onChange={(value) => onChange({ value, clearing: false })}
      caption={input.clearing && <span className="text-critical">Will be cleared on save.</span>}
      action={
        isSet &&
        !lockedBy && (
          <Button
            type="button"
            variant="link"
            size="inline"
            aria-label={input.clearing ? `Keep the ${label}` : `Clear the ${label}`}
            onClick={() => onChange({ value: "", clearing: !input.clearing })}
          >
            {input.clearing ? "Keep" : "Clear"}
          </Button>
        )
      }
    />
  )
}
