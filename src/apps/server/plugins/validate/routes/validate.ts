import { guard } from "../../../core/http/guard";
import { validationModel } from "../model";
import type { $Requests, $Validation } from "../../../types/application";
import type { Metrics } from "../../../core/observability/Metrics";

export const validateLicense = (
	service: $Validation,
	requests: $Requests,
	metrics: Metrics,
) =>
	guard(requests, "licenses:validate").post(
		"/validate",
		{
			body: validationModel.body,
			response: validationModel.response,
			detail: {
				tags: ["Validation"],
				summary:
					"Validate a licence and read its full information without consuming usage",
				security: [{ bearerAuth: [] }],
				"x-required-scope": "licenses:validate",
			},
		},
		async ({ body, operation }) => {
			const result = await service.validate(body, operation);
			metrics.validation(result.data.code);
			return result;
		},
	);
