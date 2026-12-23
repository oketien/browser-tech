//! The app's languages on the Rust side: which ones exist, the one a fresh
//! install starts in, the tag services get, and the few texts Rust shows by
//! itself (tray menu, task notices, starter statuses). The window has its own,
//! far larger, set in src/locales.

/// Every language the app speaks, in the order of the columns of `TEXTS`.
/// Vietnamese is the primary language and the default.
pub const LANGUAGES: [&str; 11] = ["vi", "en", "de", "es", "fr", "ja", "ko", "pt", "ru", "tr", "zh"];

pub const DEFAULT: &str = "vi";

/// The app's code for a language tag ("de-AT", "pt_BR", "zh-Hans-CN", "EN"),
/// if the app speaks it. Portuguese is Brazilian and Chinese is Simplified:
/// a Portugal or Taiwan system still reads them more easily than English.
pub fn normalize(tag: &str) -> Option<&'static str> {
  let primary = tag.trim().split(['-', '_', '.', '@']).next()?.to_ascii_lowercase();
  LANGUAGES.into_iter().find(|l| *l == primary)
}

/// The language a fresh install starts in, from the system's locale:
/// - one the app speaks: that one (a German system gets German);
/// - another language (Italian, Thai…): English, which its user more likely
///   reads than Vietnamese;
/// - none at all (unset, or the bare "C" / "POSIX" of a server or CI
///   machine): Vietnamese, the app's primary language.
///
/// The first step of the welcome dialog shows the choice, so a wrong guess
/// costs one click. Only a missing settings file gets here: a file without
/// a language (older versions always wrote one) keeps Vietnamese.
pub fn from_system(locale: Option<&str>) -> &'static str {
  let Some(tag) = locale.map(str::trim).filter(|t| !t.is_empty()) else { return DEFAULT };
  if matches!(tag.split(['.', '@']).next(), Some("C" | "POSIX" | "c" | "posix")) {
    return DEFAULT;
  }
  normalize(tag).unwrap_or("en")
}

/// What `from_system` picks on this computer.
pub fn system_language() -> &'static str {
  from_system(tauri_plugin_os::locale().as_deref())
}

/// The BCP 47 tag sent to services that pick a translation themselves
/// (addons.mozilla.org, an extension's _locales): regional where the bare
/// code would land on another variety.
pub fn tag(lang: &str) -> &'static str {
  match normalize(lang).unwrap_or(DEFAULT) {
    "en" => "en-US",
    "es" => "es-ES",
    "pt" => "pt-BR",
    "zh" => "zh-CN",
    other => other,
  }
}

/// Columns: vi, en, de, es, fr, ja, ko, pt, ru, tr, zh. Placeholders in
/// braces are filled by `fill`.
const TEXTS: &[(&str, [&str; 11])] = &[
  (
    "tray.open",
    [
      "Mở Camou Manager",
      "Open Camou Manager",
      "Camou Manager öffnen",
      "Abrir Camou Manager",
      "Ouvrir Camou Manager",
      "Camou Manager を開く",
      "Camou Manager 열기",
      "Abrir o Camou Manager",
      "Открыть Camou Manager",
      "Camou Manager'ı aç",
      "打开 Camou Manager",
    ],
  ),
  (
    "tray.running",
    [
      "Profile đang chạy",
      "Running profiles",
      "Laufende Profile",
      "Perfiles en ejecución",
      "Profils ouverts",
      "実行中のプロファイル",
      "실행 중인 프로필",
      "Perfis em execução",
      "Запущенные профили",
      "Çalışan profiller",
      "运行中的环境",
    ],
  ),
  (
    "tray.none",
    [
      "Không có profile nào đang chạy",
      "No profiles running",
      "Keine Profile geöffnet",
      "Ningún perfil en ejecución",
      "Aucun profil ouvert",
      "実行中のプロファイルはありません",
      "실행 중인 프로필이 없습니다",
      "Nenhum perfil em execução",
      "Нет запущенных профилей",
      "Çalışan profil yok",
      "没有运行中的环境",
    ],
  ),
  (
    "tray.new",
    [
      "Tạo profile mới",
      "New profile",
      "Neues Profil",
      "Nuevo perfil",
      "Nouveau profil",
      "新規プロファイル",
      "새 프로필",
      "Novo perfil",
      "Новый профиль",
      "Yeni profil",
      "新建环境",
    ],
  ),
  (
    "tray.settings",
    ["Cài đặt", "Settings", "Einstellungen", "Ajustes", "Paramètres", "設定", "설정", "Configurações", "Настройки", "Ayarlar", "设置"],
  ),
  ("tray.quit", ["Thoát", "Quit", "Beenden", "Salir", "Quitter", "終了", "종료", "Sair", "Выйти", "Çık", "退出"]),
  (
    "notice.summary",
    [
      "{ok} thành công, {failed} lỗi, {rows} dòng dữ liệu",
      "{ok} ok, {failed} failed, {rows} rows of data",
      "erfolgreich: {ok}, fehlgeschlagen: {failed}, Datenzeilen: {rows}",
      "correctos: {ok}, con error: {failed}, filas de datos: {rows}",
      "réussis : {ok}, en échec : {failed}, lignes de données : {rows}",
      "成功 {ok}、失敗 {failed}、データ {rows} 行",
      "성공 {ok}, 실패 {failed}, 데이터 {rows}행",
      "sucesso: {ok}, falha: {failed}, linhas de dados: {rows}",
      "успешно: {ok}, с ошибкой: {failed}, строк данных: {rows}",
      "{ok} başarılı, {failed} başarısız, {rows} veri satırı",
      "成功 {ok}，失败 {failed}，数据 {rows} 行",
    ],
  ),
  (
    "notice.agentDone",
    [
      "trợ lý AI đã xong",
      "the AI agent is done",
      "der KI-Assistent ist fertig",
      "el asistente de IA ha terminado",
      "l'assistant IA a terminé",
      "AI アシスタントが完了しました",
      "AI 어시스턴트가 완료했습니다",
      "o assistente de IA terminou",
      "ИИ-ассистент завершил работу",
      "yapay zekâ asistanı işini bitirdi",
      "AI 助手已完成",
    ],
  ),
  (
    "notice.agentStopped",
    ["đã dừng", "stopped", "gestoppt", "detenido", "arrêté", "停止しました", "중지됨", "interrompido", "остановлено", "durduruldu", "已停止"],
  ),
  (
    "notice.agentMaxSteps",
    [
      "dừng vì chạm giới hạn số bước",
      "stopped at the step limit",
      "beim Schrittlimit gestoppt",
      "detenido al llegar al límite de pasos",
      "arrêté à la limite d'étapes",
      "ステップ数の上限で停止しました",
      "단계 수 한도에 도달해 중지됨",
      "interrompido no limite de etapas",
      "остановлено: достигнут лимит шагов",
      "adım sınırında durduruldu",
      "已达步数上限，已停止",
    ],
  ),
  (
    "notice.agentRefused",
    [
      "mô hình từ chối yêu cầu",
      "the model declined",
      "das Modell hat abgelehnt",
      "el modelo se negó",
      "le modèle a refusé",
      "モデルが要求を断りました",
      "모델이 요청을 거절했습니다",
      "o modelo recusou",
      "модель отказалась",
      "model isteği reddetti",
      "模型拒绝了请求",
    ],
  ),
  (
    "notice.agentError",
    ["lỗi: {error}", "error: {error}", "Fehler: {error}", "error: {error}", "erreur : {error}", "エラー: {error}", "오류: {error}", "erro: {error}", "ошибка: {error}", "hata: {error}", "错误：{error}"],
  ),
  (
    "notice.testTask",
    [
      "Thử thông báo",
      "Test notice",
      "Testbenachrichtigung",
      "Aviso de prueba",
      "Notification de test",
      "テスト通知",
      "테스트 알림",
      "Notificação de teste",
      "Тестовое уведомление",
      "Test bildirimi",
      "测试通知",
    ],
  ),
  (
    "notice.testSummary",
    [
      "thông báo hoạt động",
      "notices work",
      "Benachrichtigungen funktionieren",
      "los avisos funcionan",
      "les notifications fonctionnent",
      "通知は正常に届いています",
      "알림이 정상적으로 작동합니다",
      "as notificações funcionam",
      "уведомления работают",
      "bildirimler çalışıyor",
      "通知正常",
    ],
  ),
  ("status.new", ["Mới", "New", "Neu", "Nuevo", "Nouveau", "新規", "신규", "Novo", "Новый", "Yeni", "新建"]),
  ("status.active", ["Đang dùng", "Active", "Aktiv", "Activo", "Actif", "使用中", "사용 중", "Ativo", "Активный", "Aktif", "使用中"]),
  (
    "status.warming",
    ["Đang nuôi", "Warming up", "Aufwärmen", "Calentando", "En chauffe", "ウォームアップ中", "워밍업 중", "Aquecendo", "Прогрев", "Isıtılıyor", "养号中"],
  ),
  ("status.banned", ["Bị khóa", "Banned", "Gesperrt", "Bloqueado", "Banni", "凍結", "차단됨", "Banido", "Заблокирован", "Yasaklı", "已封禁"]),
];

/// `key` in `lang`; English where that language has no text for it.
pub fn text_in(lang: &str, key: &str) -> &'static str {
  let col = normalize(lang).and_then(|l| LANGUAGES.iter().position(|x| *x == l)).unwrap_or(0);
  let Some((_, texts)) = TEXTS.iter().find(|(k, _)| *k == key) else {
    tracing::warn!("no text {key}");
    return "";
  };
  if texts[col].is_empty() { texts[1] } else { texts[col] }
}

/// `key` in the app's language.
pub fn text(key: &str) -> &'static str {
  text_in(&crate::settings::get().language, key)
}

/// A text with its {name} placeholders filled.
pub fn fill(template: &str, values: &[(&str, &dyn std::fmt::Display)]) -> String {
  let mut out = template.to_string();
  for (name, value) in values {
    out = out.replace(&format!("{{{name}}}"), &value.to_string());
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn normalizes_tags_to_the_app_languages() {
    assert_eq!(normalize("de-AT"), Some("de"));
    assert_eq!(normalize("pt_BR.UTF-8"), Some("pt"));
    assert_eq!(normalize("zh-Hans-CN"), Some("zh"));
    assert_eq!(normalize("EN"), Some("en"));
    assert_eq!(normalize("it-IT"), None);
    assert_eq!(normalize(""), None);
  }

  #[test]
  fn a_fresh_install_follows_the_system() {
    assert_eq!(from_system(Some("de-DE")), "de");
    assert_eq!(from_system(Some("ja-JP")), "ja");
    assert_eq!(from_system(Some("zh-TW")), "zh");
    assert_eq!(from_system(Some("pt-PT")), "pt");
    assert_eq!(from_system(Some("vi-VN")), "vi");
    assert_eq!(from_system(Some("en-US")), "en");
    // A language the app does not speak: English.
    assert_eq!(from_system(Some("it-IT")), "en");
    assert_eq!(from_system(Some("th")), "en");
    // Nothing to go by: Vietnamese.
    assert_eq!(from_system(None), "vi");
    assert_eq!(from_system(Some("")), "vi");
    assert_eq!(from_system(Some("C")), "vi");
    assert_eq!(from_system(Some("C.UTF-8")), "vi");
    assert_eq!(from_system(Some("POSIX")), "vi");
  }

  #[test]
  fn every_text_in_every_language() {
    for (key, texts) in TEXTS {
      for (i, t) in texts.iter().enumerate() {
        assert!(!t.trim().is_empty(), "{key} is empty in {}", LANGUAGES[i]);
        // The same placeholders as English.
        let names = |s: &str| {
          let mut v: Vec<String> = s.split('{').skip(1).filter_map(|p| p.split_once('}').map(|(n, _)| n.to_string())).collect();
          v.sort();
          v
        };
        assert_eq!(names(t), names(texts[1]), "{key} in {}", LANGUAGES[i]);
      }
    }
    assert_eq!(text_in("de", "tray.quit"), "Beenden");
    assert_eq!(text_in("zh-CN", "tray.settings"), "设置");
    // An unknown language reads as the default.
    assert_eq!(text_in("xx", "tray.quit"), "Thoát");
    let s = fill(text_in("ru", "notice.summary"), &[("ok", &3), ("failed", &1), ("rows", &20)]);
    assert_eq!(s, "успешно: 3, с ошибкой: 1, строк данных: 20");
  }

  #[test]
  fn service_tags_are_regional_where_needed() {
    assert_eq!(tag("vi"), "vi");
    assert_eq!(tag("en"), "en-US");
    assert_eq!(tag("pt"), "pt-BR");
    assert_eq!(tag("zh"), "zh-CN");
    assert_eq!(tag("ja"), "ja");
    assert_eq!(tag("bogus"), "vi");
  }
}
