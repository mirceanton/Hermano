import type { SettingsResponse } from "@hermano/shared"
import { useEffect, useState } from "react"
import { SettingsSection, useSettingsForm } from "@/components/settings/form"
import { TemplateEditor } from "@/components/template-editor"
import { Button } from "@/components/ui/button"

export function MessageTemplateSection({ messageTemplate }: { messageTemplate: SettingsResponse["messageTemplate"] }) {
  const { value: savedTemplate, builtIn } = messageTemplate
  const form = useSettingsForm()
  const [template, setTemplate] = useState(savedTemplate)
  useEffect(() => setTemplate(savedTemplate), [savedTemplate])

  // Saving the built-in text stores nothing, so the default keeps following the built-in version.
  function save(value: string) {
    form.save({ messageTemplate: value === builtIn ? null : value })
  }

  return (
    <SettingsSection
      title="Message template"
      description={
        <>
          The message sent to the agent. Each rule can override it. Use <code className="text-[13px]">{"{{variable}}"}</code> references; there is no logic.
        </>
      }
      form={form}
      onSubmit={() => save(template)}
      actions={
        <Button
          type="button"
          variant="outline"
          disabled={form.isPending || template === builtIn}
          onClick={() => {
            setTemplate(builtIn)
            save(builtIn)
          }}
        >
          Reset to built-in
        </Button>
      }
    >
      <TemplateEditor
        value={template}
        onChange={(value) => {
          setTemplate(value)
          form.changed()
        }}
        fallback={builtIn}
      />
    </SettingsSection>
  )
}
