-- A question the agent asks is a tool call too: it is asked and answered like an approval, so the column covers both.
ALTER TABLE `agent_run_tool_calls` RENAME COLUMN `approval_requested_at` TO `input_requested_at`;
