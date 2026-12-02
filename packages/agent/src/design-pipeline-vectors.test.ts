import { describe, expect, it } from 'vitest';
import * as pipeline from './design-pipeline';

/**
 * 설계 파이프라인의 순수 함수(design-pipeline.ts)를 Rust로 옮기면서(ADR-191 3o) JS와 Rust가 다르게 읽기 쉬운 입력을 고정한다.
 * 기대값은 옮기기 전 TS 구현이 낸 값이다(JSON.stringify 글자 — 키 순서 포함). 의도한 차이로 적은 벡터는 없다(짝 없는 서로게이트는 napi 경계에서 U+FFFD가 되지만 벡터에는 넣지 않았다).
 * 특수한 값은 표시 객체로 적는다: {"$num":"NaN"}(NaN·Infinity·-0), {"$undef":true}(undefined). 보이지 않는 글자는 \u 이스케이프로 적었다.
 *
 * 막는 검사(checkDesignApproval) 벡터는 "거의 같은" 거부 입력을 하나씩 넣는다: 요구사항 id `R-1` 대 `R-10`·`r-1`·` R-1`·`R-1 `·전각·ZWSP, 상태 `approved` 대
 * `Approved`·`approved `·`APPROVED`·키릴 а·빈 글자·글자가 아닌 값, 빈 목록, 승인된 기록의 망가진 id 목록(읽지 않는다). 경로(designPipelineDocPath)는 접두·대소문자·`./`·`design//`·`designx`·`.MD`·
 * 줄 끝 글자·전각 숫자를 넣었다. 검토 독립성은 `unknown` 계열(대소문자·공백만 다른 값 포함)이 독립으로 읽히지 않음을 고정한다.
 */

interface Vector {
  fn: string;
  note: string;
  args: unknown[];
  expected?: unknown;
  throws?: true;
}

function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('$num' in record) return Number(record['$num']);
    if ('$undef' in record) return undefined;
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, revive(item)]));
  }
  return value;
}

const IMPLS = pipeline as unknown as Record<string, (...args: unknown[]) => unknown>;

const VECTORS: Vector[] = [
  {"fn":"designPipelineDocPath","note":"번호 1 제목 \"채팅 입력 설계\"","args":[1,"채팅 입력 설계"],"expected":"docs/design/01-채팅-입력-설계.md"},
  {"fn":"designPipelineDocPath","note":"번호 0 제목 \"x\"","args":[0,"x"],"expected":"docs/design/00-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 9 제목 \"x\"","args":[9,"x"],"expected":"docs/design/09-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 10 제목 \"x\"","args":[10,"x"],"expected":"docs/design/10-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 99 제목 \"x\"","args":[99,"x"],"expected":"docs/design/99-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 100 제목 \"x\"","args":[100,"x"],"expected":"docs/design/100-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 -1 제목 \"x\"","args":[-1,"x"],"expected":"docs/design/0-1-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 1.5 제목 \"x\"","args":[1.5,"x"],"expected":"docs/design/01.5-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 9.99 제목 \"x\"","args":[9.99,"x"],"expected":"docs/design/09.99-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 NaN 제목 \"x\"","args":[{"$num":"NaN"},"x"],"expected":"docs/design/NaN-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 Infinity 제목 \"x\"","args":[{"$num":"Infinity"},"x"],"expected":"docs/design/Infinity-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 -0 제목 \"x\"","args":[{"$num":"-0"},"x"],"expected":"docs/design/00-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 1e+21 제목 \"x\"","args":[1e+21,"x"],"expected":"docs/design/1e+21-x.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"../etc/passwd\"","args":[5,"../etc/passwd"],"expected":"docs/design/05-..etcpasswd.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"a/b\"","args":[5,"a/b"],"expected":"docs/design/05-ab.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"a\\\\b\"","args":[5,"a\\b"],"expected":"docs/design/05-ab.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"..\"","args":[5,".."],"expected":"docs/design/05-...md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"\"","args":[5,""],"expected":"docs/design/05-제목-없음.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"   \"","args":[5,"   "],"expected":"docs/design/05-제목-없음.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"질문: \\\"이게 맞나?\\\" / 확인\"","args":[5,"질문: \"이게 맞나?\" / 확인"],"expected":"docs/design/05-질문-이게-맞나-확인.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"  앞뒤  공백  \"","args":[5,"  앞뒤  공백  "],"expected":"docs/design/05-앞뒤-공백.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"a---b\"","args":[5,"a---b"],"expected":"docs/design/05-a-b.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"-a-\"","args":[5,"-a-"],"expected":"docs/design/05-a.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"\"","args":[5,""],"expected":"docs/design/05-.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"﻿ 제목 ﻿\"","args":[5,"﻿ 제목 ﻿"],"expected":"docs/design/05-제목.md"},
  {"fn":"designPipelineDocPath","note":"번호 5 제목 \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxx","args":[5,"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"],"expected":"docs/design/05-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.md"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"docs/design/01-a.md\"","args":["docs/design/01-a.md"],"expected":"docs/design/01-a.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \".md\"","args":[".md"],"expected":".meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.md.md\"","args":["a.md.md"],"expected":"a.md.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.MD\"","args":["a.MD"],"expected":"a.MD"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.Md\"","args":["a.Md"],"expected":"a.Md"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.md \"","args":["a.md "],"expected":"a.md "},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.md\\n\"","args":["a.md\n"],"expected":"a.md\n"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.md\\r\"","args":["a.md\r"],"expected":"a.md\r"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.mdx\"","args":["a.mdx"],"expected":"a.mdx"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"\"","args":[""],"expected":""},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"md\"","args":["md"],"expected":"md"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.md.meta.json\"","args":["a.md.meta.json"],"expected":"a.md.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"docs/design/01-.md\"","args":["docs/design/01-.md"],"expected":"docs/design/01-.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"x.md/y\"","args":["x.md/y"],"expected":"x.md/y"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \".md.md.md\"","args":[".md.md.md"],"expected":".md.md.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a.meta.json\"","args":["a.meta.json"],"expected":"a.meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \" .md\"","args":[" .md"],"expected":" .meta.json"},
  {"fn":"designPipelineSidecarPath","note":"사이드카 \"a\\n.md\"","args":["a\n.md"],"expected":"a\n.meta.json"},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1\" 대 문서 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-10\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-10"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-10\" 대 문서 R-1(초안)","args":[["R-10"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"r-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["r-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"r-1\" 대 문서 R-1(초안)","args":[["r-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \" R-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[" R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \" R-1\" 대 문서 R-1(초안)","args":[[" R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1 \" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1 "],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1 \" 대 문서 R-1(초안)","args":[["R-1 "],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1\\n\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1\n"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1\\n\" 대 문서 R-1(초안)","args":[["R-1\n"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-\" 대 문서 R-1(초안)","args":[["R-"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R\" 대 문서 R-1(초안)","args":[["R"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1.1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1.1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1.1\" 대 문서 R-1(초안)","args":[["R-1.1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"-1\" 대 문서 R-1(초안)","args":[["-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1R-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1R-1\" 대 문서 R-1(초안)","args":[["R-1R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[""],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"\" 대 문서 R-1(초안)","args":[[""],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R−1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R−1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R−1\" 대 문서 R-1(초안)","args":[["R−1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-１\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-１"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-１\" 대 문서 R-1(초안)","args":[["R-１"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-1​\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1​"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-1​\" 대 문서 R-1(초안)","args":[["R-1​"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"​R-1\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["​R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"​R-1\" 대 문서 R-1(초안)","args":[["​R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 id \"R-01\" 대 요청 R-1(초안)","args":[["R-1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-01"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id \"R-01\" 대 문서 R-1(초안)","args":[["R-01"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R-1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"상태 \"draft\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approved\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"상태 \"Approved\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"Approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"Approved","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"APPROVED\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"APPROVED","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"APPROVED","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approved \"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved ","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved ","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \" approved\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":" approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":" approved","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approved\\n\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved\n","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved\n","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approve\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approve","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approve","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approvedx\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approvedx","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approvedx","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"x-approved\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"x-approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"x-approved","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approved,draft\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved,draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved,draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \" \"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":" ","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":" ","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"rejected\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"rejected","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"rejected","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"review\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"review","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"review","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 undefined","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":{"$undef":true},"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":{"$undef":true},"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 null","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":null,"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":null,"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 1","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":1,"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":1,"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 true","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":true,"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":true,"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 false","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":false,"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":false,"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 [\"approved\"]","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":["approved"],"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":["approved"],"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 {\"s\":\"approved\"}","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":{"s":"approved"},"createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":{"s":"approved"},"createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"аpproved\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"аpproved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"аpproved","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"상태 \"approved​\"","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved​","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"approved​","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"요청 id 없음(문서가 망가져도 읽지 않는다)","args":[[],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 id 없음 + 망가진 문서","args":[[],[null,5,"x"]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서 목록이 비어 있음","args":[["R1"],[]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"문서의 requirementIds가 빔(초안)","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"다른 요구사항만 다룸","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R2","R3"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"여러 문서 중 막는 것만","args":[["R2"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R2"],"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":3,"title":"t","requirementIds":["R2","R9"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":4,"title":"t","requirementIds":["R2"],"bundles":[],"status":"Approved","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":5,"title":"t","requirementIds":["R2"],"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":3,"title":"t","requirementIds":["R2","R9"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":4,"title":"t","requirementIds":["R2"],"bundles":[],"status":"Approved","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"요청 id 여럿(하나만 걸려도 막는다)","args":[["R7","R1","R8"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"요청에 같은 id 두 번","args":[["R1","R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"시나리오 id R1.1은 R1과 다르다","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1.1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"요청 R1.1은 문서 R1과 다르다","args":[["R1.1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"승인된 문서는 requirementIds가 망가져도 읽지 않는다","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":5,"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":null,"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":{"$undef":true},"bundles":[],"status":"approved","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds가 문자열","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":"R1","bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"throws":true},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds가 null","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":null,"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"throws":true},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds가 없음","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":{"$undef":true},"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"throws":true},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds가 객체","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":{"0":"R1","length":1},"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"throws":true},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds에 글자가 아닌 값","args":[["R1","1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[1,null,{"$undef":true},{"a":1},["R1"]],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"승인 아닌 문서의 requirementIds에 글자가 아닌 값 뒤 일치","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[1,null,"R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[1,null,"R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"문서가 null","args":[["R1"],[null]],"throws":true},
  {"fn":"checkDesignApproval","note":"문서가 글자","args":[["R1"],["draft"]],"throws":true},
  {"fn":"checkDesignApproval","note":"문서가 숫자","args":[["R1"],[5]],"throws":true},
  {"fn":"checkDesignApproval","note":"문서가 undefined","args":[["R1"],[{"$undef":true}]],"throws":true},
  {"fn":"checkDesignApproval","note":"앞 문서가 막고 뒤 문서가 망가짐","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"},{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":5,"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"throws":true},
  {"fn":"checkDesignApproval","note":"__proto__ 같은 id","args":[["__proto__","constructor","toString"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["__proto__"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["__proto__"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"공백 id","args":[[" "],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[" ",""],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[" ",""],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"빈 id","args":[[""],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[""],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":true,"blockingDocs":[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[""],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]}},
  {"fn":"checkDesignApproval","note":"요청의 빈 id는 빈 목록이 아니다","args":[[""],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":[],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"대소문자 R1 대 r1","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["r1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"접두 R1 대 R10","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R10","R100","R1.1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"접미 R10 대 R1","args":[["R10"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["R1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"checkDesignApproval","note":"포함 R1 대 xR1x","args":[["R1"],[{"path":"docs/design/01-a.md","number":1,"title":"t","requirementIds":["xR1x","R1x","xR1"],"bundles":[],"status":"draft","createdAt":"x","createdBy":"y"}]],"expected":{"blocked":false,"blockingDocs":[]}},
  {"fn":"reviewIndependence","note":"\"claude\" 대 \"claude\"","args":["claude","claude"],"expected":"same-family"},
  {"fn":"reviewIndependence","note":"\"claude\" 대 \"unknown\"","args":["claude","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"claude\" 대 \"openai\"","args":["claude","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"claude\" 대 \"\"","args":["claude",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"openai\" 대 \"claude\"","args":["openai","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"openai\" 대 \"unknown\"","args":["openai","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"openai\" 대 \"openai\"","args":["openai","openai"],"expected":"same-family"},
  {"fn":"reviewIndependence","note":"\"openai\" 대 \"\"","args":["openai",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"google\" 대 \"claude\"","args":["google","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"google\" 대 \"unknown\"","args":["google","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"google\" 대 \"openai\"","args":["google","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"google\" 대 \"\"","args":["google",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"commandcode\" 대 \"claude\"","args":["commandcode","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"commandcode\" 대 \"unknown\"","args":["commandcode","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"commandcode\" 대 \"openai\"","args":["commandcode","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"commandcode\" 대 \"\"","args":["commandcode",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"opencode\" 대 \"claude\"","args":["opencode","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"opencode\" 대 \"unknown\"","args":["opencode","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"opencode\" 대 \"openai\"","args":["opencode","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"opencode\" 대 \"\"","args":["opencode",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknown\" 대 \"claude\"","args":["unknown","claude"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"unknown\" 대 \"unknown\"","args":["unknown","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"unknown\" 대 \"openai\"","args":["unknown","openai"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"unknown\" 대 \"\"","args":["unknown",""],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"Claude\" 대 \"claude\"","args":["Claude","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"Claude\" 대 \"unknown\"","args":["Claude","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"Claude\" 대 \"openai\"","args":["Claude","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"Claude\" 대 \"\"","args":["Claude",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"claude \" 대 \"claude\"","args":["claude ","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"claude \" 대 \"unknown\"","args":["claude ","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"claude \" 대 \"openai\"","args":["claude ","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"claude \" 대 \"\"","args":["claude ",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\" claude\" 대 \"claude\"","args":[" claude","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\" claude\" 대 \"unknown\"","args":[" claude","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\" claude\" 대 \"openai\"","args":[" claude","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\" claude\" 대 \"\"","args":[" claude",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknown \" 대 \"claude\"","args":["unknown ","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknown \" 대 \"unknown\"","args":["unknown ","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"unknown \" 대 \"openai\"","args":["unknown ","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknown \" 대 \"\"","args":["unknown ",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"UNKNOWN\" 대 \"claude\"","args":["UNKNOWN","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"UNKNOWN\" 대 \"unknown\"","args":["UNKNOWN","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"UNKNOWN\" 대 \"openai\"","args":["UNKNOWN","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"UNKNOWN\" 대 \"\"","args":["UNKNOWN",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"Unknown\" 대 \"claude\"","args":["Unknown","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"Unknown\" 대 \"unknown\"","args":["Unknown","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"Unknown\" 대 \"openai\"","args":["Unknown","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"Unknown\" 대 \"\"","args":["Unknown",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknow\" 대 \"claude\"","args":["unknow","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknow\" 대 \"unknown\"","args":["unknow","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"unknow\" 대 \"openai\"","args":["unknow","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"unknow\" 대 \"\"","args":["unknow",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"\" 대 \"claude\"","args":["","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"\" 대 \"unknown\"","args":["","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"\" 대 \"openai\"","args":["","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"\" 대 \"\"","args":["",""],"expected":"same-family"},
  {"fn":"reviewIndependence","note":"\"independent\" 대 \"claude\"","args":["independent","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"independent\" 대 \"unknown\"","args":["independent","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"independent\" 대 \"openai\"","args":["independent","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"independent\" 대 \"\"","args":["independent",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"same-family\" 대 \"claude\"","args":["same-family","claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"same-family\" 대 \"unknown\"","args":["same-family","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"\"same-family\" 대 \"openai\"","args":["same-family","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"\"same-family\" 대 \"\"","args":["same-family",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"claude\"","args":["claude","claude"],"expected":"same-family"},
  {"fn":"reviewIndependence","note":"claude 대 \"openai\"","args":["claude","openai"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"google\"","args":["claude","google"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"commandcode\"","args":["claude","commandcode"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"opencode\"","args":["claude","opencode"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"unknown\"","args":["claude","unknown"],"expected":"unknown"},
  {"fn":"reviewIndependence","note":"claude 대 \"Claude\"","args":["claude","Claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"claude \"","args":["claude","claude "],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \" claude\"","args":["claude"," claude"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"unknown \"","args":["claude","unknown "],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"UNKNOWN\"","args":["claude","UNKNOWN"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"Unknown\"","args":["claude","Unknown"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"unknow\"","args":["claude","unknow"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"\"","args":["claude",""],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"independent\"","args":["claude","independent"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"claude 대 \"same-family\"","args":["claude","same-family"],"expected":"independent"},
  {"fn":"reviewIndependence","note":"unknown 둘","args":["unknown","unknown"],"expected":"unknown"},
];

describe('design-pipeline 벡터(옛 TS 구현이 낸 값)', () => {
  for (const [index, vector] of VECTORS.entries()) {
    it(`${index} ${vector.fn}: ${vector.note}`, () => {
      const impl = IMPLS[vector.fn]!;
      const args = revive(vector.args) as unknown[];
      if (vector.throws) {
        expect(() => impl(...args)).toThrow();
        return;
      }
      const actual = impl(...args);
      const expected = revive(vector.expected);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      if (typeof expected === 'number') expect(Object.is(actual, expected)).toBe(true); // NaN·-0·Infinity 구별
    });
  }

  it('벡터가 비지 않았고 함수마다 있다', () => {
    expect(VECTORS.length).toBeGreaterThan(182);
    const names = new Set(VECTORS.map((vector) => vector.fn));
    for (const name of ['designPipelineDocPath', 'designPipelineSidecarPath', 'checkDesignApproval', 'reviewIndependence']) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it('열린 쪽 거부 벡터를 충분히 담았다(승인 확인은 막는 쪽 기대값 수를 센다)', () => {
    const approval = VECTORS.filter((vector) => vector.fn === 'checkDesignApproval' && !vector.throws);
    const blocked = approval.filter((vector) => (vector.expected as { blocked: boolean }).blocked);
    expect(approval.length).toBeGreaterThan(60);
    expect(blocked.length).toBeGreaterThan(20);
    expect(approval.length - blocked.length).toBeGreaterThan(20);
  });
});
