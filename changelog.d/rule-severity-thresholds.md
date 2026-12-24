### Fixed

- **Repeated Prompts** is reported as high only above its `highThreshold` of 20 duplicates instead of from the first
  finding, because the `severity:` line of a detection rule can now read the rule's thresholds (#432)
