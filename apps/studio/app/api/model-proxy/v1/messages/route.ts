import { handleModelProxy } from '@/lib/server/model-proxy';

/**
 * 컨테이너 안의 자체 CLI(API 모드)가 모델 요청을 보내는 곳. 로그인 쿠키가 아니라 세션 토큰(`x-api-key`)으로만 인증하므로
 * 앞단 인증(auth.ts의 MODEL_PROXY_PATH)이 이 경로 하나만 통과시킨다. POST 말고는 받지 않는다(405).
 * 상류 주소·키·모델 허용 목록은 서버 설정이다(model-proxy-config.ts)
 */
export const POST = (request: Request): Promise<Response> => handleModelProxy(request);
