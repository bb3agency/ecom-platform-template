import { CircleCheck } from "lucide-react";
import { Notice } from "@/components/ui/console";
import type { OpsAuditVerification } from "@/lib/ops-client-api";
import { formatOpsDateTime } from "@/lib/ops-format";

const ISSUE_LABELS: Record<string, string> = {
  CONTENT_CHANGED: "was edited after it was written",
  PREVIOUS_ENTRY_MISSING: "follows an entry that was deleted",
  DUPLICATE_POSITION: "shares its place with another entry",
  OLD_FORMAT_AFTER_NEW: "is in the old format, written after the new one was in use",
  UNKNOWN_FORMAT: "is in a format this version can't read",
};
const SHOWN_ISSUES = 5;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

interface OpsAuditVerifyNoticeProps {
  result: OpsAuditVerification;
}

/** Outcome of an audit log integrity check. */
export function OpsAuditVerifyNotice({ result }: OpsAuditVerifyNoticeProps) {
  const scope = result.complete
    ? `all ${plural(result.checkedEntries, "entry", "entries")}`
    : `the newest ${result.checkedEntries} of ${result.totalEntries} entries`;

  if (!result.valid) {
    return (
      <Notice tone="danger" title={`${plural(result.issueCount, "problem", "problems")} found in the audit log`}>
        <p>Checked {scope}. Entries may have been changed outside this console.</p>
        <ul className="mt-2 flex flex-col gap-1">
          {result.issues.slice(0, SHOWN_ISSUES).map((issue) => (
            <li key={`${issue.id}-${issue.kind}`} className="break-words">
              The entry from {formatOpsDateTime(issue.createdAt)} {ISSUE_LABELS[issue.kind] ?? issue.kind}. Request ID{" "}
              <span className="break-all font-mono text-xs">{issue.requestId}</span>
            </li>
          ))}
        </ul>
        {result.issueCount > SHOWN_ISSUES ? <p className="mt-1">And {result.issueCount - SHOWN_ISSUES} more.</p> : null}
      </Notice>
    );
  }

  return (
    <Notice tone="success" icon={CircleCheck} title="No problems found">
      <p>Checked {scope}.</p>
      {result.legacyEntries > 0 ? (
        <p>
          {`${plural(result.legacyEntries, "older entry uses", "older entries use")} a format that doesn't protect the operator, action or IP address.`}
          {result.unverifiableEntries > 0
            ? ` For ${result.unverifiableEntries} of them only the order could be checked, not the content.`
            : ""}
        </p>
      ) : null}
      {result.latestHash ? (
        <>
          <p>
            Latest hash: <span className="break-all font-mono text-xs">{result.latestHash}</span>
          </p>
          <p>
            {"This check can't see that the newest entries were deleted. Note the entry count: a lower count later means some were."}
          </p>
        </>
      ) : null}
    </Notice>
  );
}
