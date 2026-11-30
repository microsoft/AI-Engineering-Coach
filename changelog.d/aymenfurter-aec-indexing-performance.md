### Changed

- A full rebuild of the index is much faster. The parse worker reads the session logs in
  parallel shard processes and gives the same result as before. On a history of 11,452
  sessions, a cold rebuild went from 185 s to 10 s. Set `AEC_PARSE_SHARDS=0` to parse in one
  process (aymenfurter-aec-indexing-performance)
