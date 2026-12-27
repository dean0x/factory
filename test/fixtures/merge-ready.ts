/**
 * Recorded answers for public merged PRs of this repository. Use `gh pr view` with the readiness field list.
 * Omit the head branch. Keep only the check kind, status and conclusion or state.
 * The manual verdicts describe the merged PRs, not their state before merge.
 */
const mergedAnswer = (headRefOid: string, mergedAt: string) => ({
  state: 'MERGED',
  isDraft: false,
  headRefOid,
  mergeable: 'UNKNOWN',
  mergeStateStatus: 'UNKNOWN',
  reviewDecision: '',
  mergedAt,
  statusCheckRollup: [
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
});

export const recordedMergedPrs = [
  { number: 86, view: mergedAnswer('00888c9b5261bc94b0e8f3d2c7c142c2cf77b177', '2026-11-23T00:18:48Z') },
  { number: 85, view: mergedAnswer('ff78b8e5b86f345497d739bc48296a87abf6a966', '2026-11-22T23:52:15Z') },
  { number: 84, view: mergedAnswer('5393c3867547e125d92af61e46462df8712f039f', '2026-11-22T20:26:10Z') },
];
