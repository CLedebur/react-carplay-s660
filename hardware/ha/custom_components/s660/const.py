"""Constants for the S660 integration."""

DOMAIN = "s660"

BACKFILL_TOPIC = "s660/backfill"
ACK_TOPIC = "s660/backfill/ack"

# How long to wait for the recorder to write a batch before acking.
COMMIT_WAIT_S = 30
