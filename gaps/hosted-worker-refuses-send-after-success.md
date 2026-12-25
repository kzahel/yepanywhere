# A hosted worker can refuse a message YA reported as sent

While a turn started on the provider host itself is active,
`ProviderSessionOwner.handleControllerRequest` throws for `queuePush` ("A
provider-host session turn is already active"). `HostedMessageQueue.push` has
already returned a position, so the send was reported as a success and the
message is in the transcript view, but the provider never gets it.

Fix: have the worker hold the message until its own turn ends, or report the
refusal so that YA can queue the message again. Boss notes on such a message are
owed again, but the user's text is lost.

Found 2026-12-25 by an independent review of project boss sessions, which
reproduced it with a scripted transport.
