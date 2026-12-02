/**
 * A file path or resource name that wraps at its separators instead of mid-segment, so a long path on a phone
 * reads `infrastructure/terraform/` + `dev/vpc.tf:55`. Paths wrap after `/`; resource names after `.` and `_`
 * (`aws_s3_bucket_public_access_block.` + `site`). A segment longer than the line still breaks anywhere (the
 * `path` class), so nothing scrolls sideways.
 */
import { Fragment } from "react";

const SEPARATORS = { path: /(?<=\/)/, name: /(?<=[._/])/ } as const;

export function PathText({ text, kind = "path" }: { text: string; kind?: keyof typeof SEPARATORS }) {
  const parts = text.split(SEPARATORS[kind]);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 ? <wbr /> : null}
        </Fragment>
      ))}
    </>
  );
}
