import { guard } from "../../../core/http/guard";
import { HttpError } from "../../../core/http/HttpError";
import { validationModel } from "../model";
import type { $Requests } from "../../../types/application";

export const readClientIp = (requests: $Requests) =>
	guard(requests, "licenses:validate").get(
		"/ip",
		{
			response: validationModel.ipResponse,
			detail: {
				tags: ["Validation"],
				summary: "Read the normalized client IP address observed by the server",
				security: [{ bearerAuth: [] }],
				"x-required-scope": "licenses:validate",
			},
		},
		({ request, operation }) => {
			if (new URL(request.url).search) throw new HttpError("INVALID_REQUEST");
			return { data: { ip: operation.clientIp } };
		},
	);
