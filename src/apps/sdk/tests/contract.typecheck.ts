import type { UnwrapSchema } from "elysia";
import type {
	ApiResponse as ServerApiResponse,
	ResponseMeta as ServerResponseMeta,
} from "../../server/core/http/Response";
import type { licenseModel } from "../../server/plugins/licenses/model";
import type { validationModel } from "../../server/plugins/validate/model";
import type { $ErrorCode } from "../../server/types/http";
import type { $ValidationCode } from "../../server/types/validation";
import type {
	ApiResponse,
	ClientIpResult,
	ConsumeRequestBody,
	ConsumeResult,
	KeyzoriErrorCode,
	ResponseMeta,
	ValidateRequestBody,
	ValidationCode,
	ValidationResult,
} from "../src/index.js";

type Exact<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
			? true
			: false
		: false;

type Expect<T extends true> = T;

type ServerValidateBody = UnwrapSchema<typeof validationModel.body>;
type ServerValidationResult = UnwrapSchema<
	typeof validationModel.response
>["data"];
type ServerConsumeBody = UnwrapSchema<typeof licenseModel.consume>;
type ServerConsumeResult = UnwrapSchema<typeof licenseModel.consumed>["data"];
type ServerIpResult = UnwrapSchema<typeof validationModel.ipResponse>["data"];

export type _ValidateBodyMatches = Expect<
	Exact<ValidateRequestBody, ServerValidateBody>
>;
export type _ValidationCodeMatches = Expect<
	Exact<ValidationCode, $ValidationCode>
>;
// `validationModel.response` uses `t.UnionEnum(["VALID", ...Object.keys(validationCodes)])`,
// which TypeScript widens to `string` for `code`; verify all other fields exactly
// and verify `ValidationCode` matches `$ValidationCode` (keyof typeof validationCodes).
export type _ValidationResultMatchesExceptCode = Expect<
	Exact<Omit<ValidationResult, "code">, Omit<ServerValidationResult, "code">>
>;
export type _ValidationCodeAssignableToServer = Expect<
	ValidationResult["code"] extends ServerValidationResult["code"] ? true : false
>;
export type _ConsumeBodyMatches = Expect<
	Exact<ConsumeRequestBody, ServerConsumeBody>
>;
export type _ConsumeResultMatches = Expect<
	Exact<ConsumeResult, ServerConsumeResult>
>;
export type _IpResultMatches = Expect<Exact<ClientIpResult, ServerIpResult>>;
export type _ServerErrorCodesMatch = Expect<
	Exact<
		Exclude<
			KeyzoriErrorCode,
			"NETWORK_ERROR" | "TIMEOUT_ERROR" | "PROTOCOL_ERROR"
		>,
		$ErrorCode
	>
>;
export type _ResponseMetaMatches = Expect<
	Exact<ResponseMeta, ServerResponseMeta>
>;
export type _ApiResponseMatches = Expect<
	Exact<ApiResponse<ValidationResult>, ServerApiResponse<ValidationResult>>
>;
