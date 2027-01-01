# Evaluating boundary recovery

The paired survey tries a second symbol match when ordinary decoding fails near a chip boundary. [Initial field checks](https://github.com/vpsman/airtrace/pull/23) found occasional extra observations. Fixed-channel traffic could explain all of them. The following is a proposed maintenance test. It has not been run with a known transmitter.

## Compare identical inputs

Feed each complete eligible 100 ms lane to both decoders. Disable only the boundary fallback in the control. Keep the filter, ordinary search, checksum, sender checks and payload skipping identical. Match by receiver, listening frequency and window. Count gains and losses separately, including windows that lost all observations. Keep only aggregates. Report incomplete and unmatched inputs separately.

## Controlled test

Use an isolated test setup with a known transmitter. Run two independent sessions. In each session, test every combination below.

- Both lanes, with the transmitter offset from the listening frequency by 0, ±5, ±10 or ±15 MHz.
- Three received power levels spanning weak, intermediate and strong reception. Select and record the levels in dBm during calibration, then hold them fixed for both sessions.
- Short and long valid frames with 13-byte and 127-byte PSDUs, a readable sender and a known sequence.

Schedule 1,000 transmissions per combination per session, entirely inside matched windows and spread across chip alignments. That is 84,000 frames per session. Count each known frame at most once per decoder. Include equal listening time with the transmitter off. Investigate unexpected decodes and any lost ordinary matches before drawing conclusions. Report each offset separately. Only the zero-offset cases count toward the on-channel result.

## Field comparison and decision

Repeat the passive comparison on two separate days. On each day use one quiet hour and one busy hour selected in advance from historical dedicated activity. Keep the production schedule unchanged. Compare recorder start times with the observer’s last segment arrivals at both boundaries. Exclude gaps from both arms.

Divide net extra observations (gains minus losses) by the sum of monitored hours across receivers, including time between scheduled visits. Report results by receiver, period and polarity, with uncertainty estimates that account for clustering by receiver and time. Report CPU and skipped lanes. Check ordinary recordings and coverage against the same inputs with the survey disabled.

Use these engineering thresholds to reassess the extra code. They are not sensitivity estimates.

- In each controlled session, require at least 60 net additional known frames per lane across the 6,000 on-channel transmissions per lane (one percentage point).
- In each field day, require at least one net additional observation per receiver-hour across the two periods combined. Require at least 100 control observations per period across receivers before counting the day.

Keep recovery if both thresholds repeat with no regression in ordinary collection and no unexplained losses or false matches. If either threshold is missed in both adequately sampled repetitions, propose removing the fallback in a separate change. Treat sparse or conflicting results as inconclusive. Off-channel gains alone cannot satisfy the controlled test.
