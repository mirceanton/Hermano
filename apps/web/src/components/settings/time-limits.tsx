import type { LockableField, SettingsResponse } from "@hermano/shared"
import { useEffect, useState } from "react"
import { Field, SettingsSection, useSettingsForm } from "@/components/settings/form"
import { MS_PER_HOUR, MS_PER_MINUTE, msToUnit, unitToMs } from "@/lib/time-input"

const INVALID = "Enter a number above 0, such as 30 or 1.5."

/** A time the API takes in milliseconds, entered in a larger unit. */
function useTimeInput({ value: savedMs, locked }: LockableField<number>, msPerUnit: number) {
  const shown = msToUnit(savedMs, msPerUnit)
  const [text, setText] = useState(shown)
  const [checked, setChecked] = useState(false)
  useEffect(() => setText(shown), [shown])

  // A saved time that is only shown rounded stays as it is until the person changes it.
  const isUnchanged = text.trim() === shown
  const ms = isUnchanged ? savedMs : unitToMs(text, msPerUnit)
  return {
    locked,
    isValid: locked || ms !== undefined,
    /** What to save, if it can be saved. */
    patch: locked || isUnchanged ? undefined : ms,
    /** Shows what is wrong with the input until it changes. */
    check: () => setChecked(true),
    field: {
      value: text,
      problem: checked && ms === undefined ? INVALID : undefined,
      rounded: isUnchanged && unitToMs(shown, msPerUnit) !== savedMs ? `Rounded here. It is exactly ${savedMs.toLocaleString("en-US")} ms. ` : "",
    },
    change(value: string) {
      setText(value)
      setChecked(false)
    },
  }
}

export function TimeLimitsSection({ agent }: { agent: SettingsResponse["agent"] }) {
  const form = useSettingsForm()
  const run = useTimeInput(agent.dispatchTimeoutMs, MS_PER_MINUTE)
  const waiting = useTimeInput(agent.awaitingInputTimeoutMs, MS_PER_HOUR)

  function handleSubmit() {
    run.check()
    waiting.check()
    if (!run.isValid || !waiting.isValid) return
    form.save({
      ...(run.patch !== undefined && { dispatchTimeoutMs: run.patch }),
      ...(waiting.patch !== undefined && { awaitingInputTimeoutMs: waiting.patch }),
    })
  }

  return (
    <SettingsSection
      title="Time limits"
      description="How long a run may take before Hermano stops it. Rules can override both."
      form={form}
      locked={run.locked && waiting.locked}
      onSubmit={handleSubmit}
    >
      <div className="grid items-start gap-x-5 gap-y-3 sm:grid-cols-2">
        <Field
          label="Run time (minutes)"
          inputMode="decimal"
          autoComplete="off"
          lockedBy={run.locked ? "HERMANO_DISPATCH_TIMEOUT_MS" : undefined}
          value={run.field.value}
          problem={run.field.problem}
          caption={run.field.rounded}
          onChange={(value) => {
            run.change(value)
            form.changed()
          }}
        />
        <Field
          label="Waiting for your answer (hours)"
          inputMode="decimal"
          autoComplete="off"
          lockedBy={waiting.locked ? "HERMANO_AWAITING_INPUT_TIMEOUT_MS" : undefined}
          value={waiting.field.value}
          problem={waiting.field.problem}
          caption={`${waiting.field.rounded}How long the agent may wait for you before its run is stopped.`}
          onChange={(value) => {
            waiting.change(value)
            form.changed()
          }}
        />
      </div>
    </SettingsSection>
  )
}
