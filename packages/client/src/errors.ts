import { Schema } from 'effect';

/** The engine could not be reached, or starting it on demand failed. */
export class OagentUnavailableError extends Schema.TaggedError<OagentUnavailableError>()(
	'OagentUnavailableError',
	{
		url: Schema.String,
		message: Schema.String,
		cause: Schema.optional(Schema.Defect()),
	},
) {}

/** The engine answered with an error (an oRPC error or a non-2xx HTTP status). */
export class OagentRequestError extends Schema.TaggedError<OagentRequestError>()(
	'OagentRequestError',
	{
		code: Schema.String,
		message: Schema.String,
		status: Schema.optional(Schema.Number),
	},
) {}

export type OagentError = OagentUnavailableError | OagentRequestError;
