-- Adds the audit action type used for Bull Board queue mutations
-- (pause/resume/retry/promote/clean/job-delete) performed from the ops console.
ALTER TYPE "OpsActionType" ADD VALUE IF NOT EXISTS 'QUEUE_MUTATION';
