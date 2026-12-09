//! 준비된(`ready`) 세션의 인프라 확인(H4c, `apps/studio/lib/server/sessions.ts`의 `ensureReadySessionInfra`와 `packages/sandbox/src/docker/ready.ts`의 `ensureInfra`).
//! 세션이 ready라고 적혀 있어도 컨테이너가 사라졌거나 멈췄을 수 있다(도커 재시작, 사람이 지움). 쓰기를 받기 전에 compose 서비스가 모두 running인지 **읽기만** 한다.
//!
//! **Node와 다른 점(사용자 결정 F2, #1300)**: Node는 빠진 서비스를 `up --detach --no-deps <빠진 것>`으로 다시 올리고 `notice` 이벤트를 낸다. 이 모듈은 **다시 올리지 않는다**.
//! 빠졌거나 멈춘 서비스가 하나라도 있으면 실패다. 다시 올리려면 `up` 줄 세우기와 마스크·포트 상태를 세션 수명 동안 쥐어야 하는데(지금 `up_state`는 켜기 하나 안의 지역값) 그 일을 하지 않기로 했다.
//! 그래서 이 모듈은 도커에 쓰는 명령(`up`·`start`·`rm`·`down`)을 부르지 않고 `ps`만 부른다. 어디에도 잇지 않았다: 부르는 것은 H4e(조립)다.
//!
//! 막는 쪽/여는 쪽: **막는 쪽**이다(실패는 쓰기 거절로 이어진다). 모르면 실패다: 세션을 못 찾음·살아 있는 세션이 아님·도커 설정을 못 읽음·모르는 제공자·`ps`가 비0으로 끝남(실행하지 못함·취소·시간 초과)·
//! 출력 해석 실패·읽은 목록에 없는 서비스. 일부만 읽고 통과하지 않는다: 기대하는 서비스(edge + 선택한 서비스) **모두**가 running이어야 한다.
//! 확인하는 쪽과 켜는 쪽은 같은 값을 읽는다: compose 프로젝트 이름(= 샌드박스 id)·compose 파일·override 파일·docker 환경은 켜기·감시·정리가 쓰는 `CreatedSandbox::compose_ref`와 같은 것이고,
//! 서비스 이름은 만들 때 정한 `selection.selected`(켜기가 `up`에 넘기는 같은 목록)와 edge 서비스다.
//!
//! 이 Future가 버려지면: `ps` 자식 프로세스가 `kill_on_drop`으로 죽는다. 남는 것이 없다(읽기만 했다). 패닉하면 호출자(H4e의 `CatchPanic`)가 실패로 바꾼다. 종료 신호가 오면 `cancel`로 끝난다.
use std::sync::Arc;
use std::time::Duration;

use jangseung_guard::edge_config::EDGE_SERVICE;
use jangseung_io::container_verify::Cancel;
use jangseung_io::readiness_io::check_services;
use jangseung_io::up_loop::ComposeRef;
use jangseung_session::status::SessionStatus;

use super::sandbox_create::PROVIDER_NAME;
use super::serve::{locked, EngineApp};

/// `docker compose ps` 한 번의 시간 상한. **잰 값이 아니다**(어림): 도커 응답이 이보다 걸리면 확인하지 못한 것으로 닫는다.
/// Node의 `ensureInfra`는 시간 상한이 없어 도커가 멈추면 쓰기 요청이 끝나지 않는다. 여기서는 끝낸다
pub const INFRA_CHECK_TIMEOUT: Duration = Duration::from_secs(30);

/// 앞머리: Node의 `ensureReadySessionInfra`가 두 갈래 모두에 쓰는 글과 같다
const PREFIX: &str = "샌드박스 인프라 문제라 코드로 고칠 수 없습니다";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InfraOutcome {
    /// 기대한 서비스가 모두 running이다(또는 ready가 아니라 확인할 것이 없다)
    Ok,
    /// 사람이 읽을 까닭
    Failed(String),
}

/// 기대하는 서비스 이름: edge + 선택한 서비스, 중복 없이 JS의 기본 `sort()`(UTF-16 코드 단위 순서)로 정렬한다(`[...new Set([edgeService, ...services])].sort()`)
pub fn expected_services(selected: &[String]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for name in std::iter::once(EDGE_SERVICE).chain(selected.iter().map(String::as_str)) {
        if !names.iter().any(|have| have == name) {
            names.push(name.to_owned());
        }
    }
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

/// 기대하는 서비스가 모두 running인지 `ps`로 읽는다. 다시 올리지 않는다. `timeout`이 지나면 확인하지 못한 것이다
pub async fn check_infra(compose: &ComposeRef, override_path: &str, selected: &[String], cancel: &Cancel, timeout: Duration) -> InfraOutcome {
    let expected = expected_services(selected);
    let read = match tokio::time::timeout(timeout, check_services(compose, override_path, &expected, Some(cancel))).await {
        Ok(read) => read,
        Err(_) => return InfraOutcome::Failed(format!("{PREFIX} — 컨테이너 상태를 확인하지 못했습니다: docker가 {}초 안에 답하지 않았습니다", timeout.as_secs_f64())),
    };
    match read {
        Err(reason) => InfraOutcome::Failed(format!("{PREFIX} — 컨테이너 상태를 확인하지 못했습니다: {reason}")),
        Ok(missing) if missing.is_empty() => InfraOutcome::Ok,
        Ok(missing) => InfraOutcome::Failed(format!(
            "{PREFIX} — {}가 running 상태가 아닙니다(컨테이너가 없거나 멈췄습니다). 이 엔진은 컨테이너를 자동으로 다시 올리지 않으니 세션을 멈추고 다시 시작하세요",
            missing.join(", ")
        )),
    }
}

impl EngineApp {
    /// `ensureReadySessionInfra(session, signal)`: 세션이 `ready`가 아니면 아무 일도 하지 않는다(Node와 같다). `ready`면 기대한 서비스가 모두 running인지 읽고, 아니면 실패다.
    /// 이 엔진이 만든 살아 있는 세션이 아니거나 읽을 값이 없으면 통과가 아니라 실패다
    pub async fn ensure_ready_session_infra(self: &Arc<Self>, session_id: &str, cancel: &Cancel) -> InfraOutcome {
        self.ensure_ready_session_infra_within(session_id, cancel, INFRA_CHECK_TIMEOUT).await
    }

    /// 시험용으로 시간 상한을 받는다
    pub async fn ensure_ready_session_infra_within(self: &Arc<Self>, session_id: &str, cancel: &Cancel, timeout: Duration) -> InfraOutcome {
        let unknown = |why: &str| InfraOutcome::Failed(format!("{PREFIX} — 컨테이너 상태를 확인하지 못했습니다: {why}"));
        let Some(shared) = self.table() else { return unknown("세션 표를 읽을 수 없습니다") };
        let boot = {
            let table = locked(&shared);
            match table.get(session_id).and_then(|entry| entry.live_boot()) {
                Some(boot) => boot,
                None => return unknown("이 엔진이 만든 살아 있는 세션이 아닙니다"),
            }
        };
        if boot.state().status() != SessionStatus::Ready {
            return InfraOutcome::Ok;
        }
        if boot.provider() != PROVIDER_NAME {
            return unknown("컨테이너 상태를 읽는 방법을 모르는 샌드박스 제공자입니다");
        }
        let config = match self.sandbox_config() {
            Ok(config) => config,
            Err(reason) => return unknown(&format!("샌드박스 설정을 Node와 같게 읽지 못했습니다: {reason}")),
        };
        let base = boot.base();
        let compose = base.compose_ref(config.docker_bin());
        check_infra(&compose, &base.override_path, &boot.selection().selected, cancel, timeout).await
    }
}
