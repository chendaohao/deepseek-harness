/** Session notification dictionaries owned by the Session UI adapter. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'notify.completed.title': '任务已完成',
  'notify.completed.body': '{title}',
  'notify.attention.title': '需要你处理',
  'notify.attention.body': '{title}',
  'notify.failed.title': '任务失败',
  'notify.failed.body': '{title}',
  'notify.denied': '系统通知已被浏览器拒绝，请在站点设置中允许通知',
  'notify.unsupported': '当前浏览器不支持系统通知',
  'settings.notify.title': '任务完成通知',
  'settings.notify.description': '页面在后台时，会话结束运行后弹出静默系统通知',
  'settings.notify.attention.title': '等待处理通知',
  'settings.notify.attention.description': '页面在后台时，会话出现需要你批准或回答的事项后弹出带声音的系统通知',
  'settings.notify.failure.title': '任务失败通知',
  'settings.notify.failure.description': '页面在后台时，会话以失败结束后弹出带声音的系统通知',
  'settings.notify.error': '保存失败，请重试',
}

/** English dictionary. */
export const en: typeof zh = {
  'notify.completed.title': 'Task finished',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Needs your attention',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Task failed',
  'notify.failed.body': '{title}',
  'notify.denied': 'System notifications are blocked by the browser. Allow them in site settings.',
  'notify.unsupported': 'System notifications are not supported in this browser',
  'settings.notify.title': 'Task completion notifications',
  'settings.notify.description': 'Show a silent system notification when a session stops running while the page is in the background',
  'settings.notify.attention.title': 'Waiting-for-you notifications',
  'settings.notify.attention.description': 'Show a system notification with sound when a session needs your approval or answer while the page is in the background',
  'settings.notify.failure.title': 'Task failure notifications',
  'settings.notify.failure.description': 'Show a system notification with sound when a session ends with a failure while the page is in the background',
  'settings.notify.error': 'Could not save. Please try again.',
}

/** Japanese dictionary. */
export const ja: typeof zh = {
  'notify.completed.title': 'タスクが完了しました',
  'notify.completed.body': '{title}',
  'notify.attention.title': '確認が必要です',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'タスクが失敗しました',
  'notify.failed.body': '{title}',
  'notify.denied': 'システム通知がブラウザーに拒否されています。サイト設定で許可してください',
  'notify.unsupported': 'このブラウザーはシステム通知に対応していません',
  'settings.notify.title': 'タスク完了通知',
  'settings.notify.description': 'ページがバックグラウンドのとき、セッションの実行終了後に無音のシステム通知を表示します',
  'settings.notify.attention.title': '確認待ち通知',
  'settings.notify.attention.description': 'ページがバックグラウンドのとき、セッションが承認や回答を必要とするとサウンド付きのシステム通知を表示します',
  'settings.notify.failure.title': 'タスク失敗通知',
  'settings.notify.failure.description': 'ページがバックグラウンドのとき、セッションが失敗で終了するとサウンド付きのシステム通知を表示します',
  'settings.notify.error': '保存できませんでした。もう一度お試しください',
}

/** Spanish dictionary. */
export const es: typeof zh = {
  'notify.completed.title': 'Tarea finalizada',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Necesita tu atención',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Tarea fallida',
  'notify.failed.body': '{title}',
  'notify.denied': 'El navegador bloquea las notificaciones del sistema. Permítelas en la configuración del sitio.',
  'notify.unsupported': 'Este navegador no admite notificaciones del sistema',
  'settings.notify.title': 'Notificaciones de tareas completadas',
  'settings.notify.description': 'Muestra una notificación del sistema silenciosa cuando una sesión termina de ejecutarse con la página en segundo plano',
  'settings.notify.attention.title': 'Notificaciones de espera',
  'settings.notify.attention.description': 'Muestra una notificación del sistema con sonido cuando una sesión necesita tu aprobación o respuesta con la página en segundo plano',
  'settings.notify.failure.title': 'Notificaciones de tareas fallidas',
  'settings.notify.failure.description': 'Muestra una notificación del sistema con sonido cuando una sesión termina con un fallo con la página en segundo plano',
  'settings.notify.error': 'No se pudo guardar. Inténtalo de nuevo.',
}

/** French dictionary. */
export const fr: typeof zh = {
  'notify.completed.title': 'Tâche terminée',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Votre attention est requise',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Tâche échouée',
  'notify.failed.body': '{title}',
  'notify.denied': 'Les notifications système sont bloquées par le navigateur. Autorisez-les dans les paramètres du site.',
  'notify.unsupported': 'Ce navigateur ne prend pas en charge les notifications système',
  'settings.notify.title': 'Notifications de fin de tâche',
  'settings.notify.description': 'Affiche une notification système silencieuse quand une session termine son exécution pendant que la page est en arrière-plan',
  'settings.notify.attention.title': 'Notifications d’attente',
  'settings.notify.attention.description': 'Affiche une notification système avec son quand une session attend votre approbation ou votre réponse pendant que la page est en arrière-plan',
  'settings.notify.failure.title': 'Notifications d’échec de tâche',
  'settings.notify.failure.description': 'Affiche une notification système avec son quand une session se termine en échec pendant que la page est en arrière-plan',
  'settings.notify.error': "Échec de l'enregistrement. Réessayez.",
}

/** German dictionary. */
export const de: typeof zh = {
  'notify.completed.title': 'Aufgabe abgeschlossen',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Braucht Ihre Bestätigung',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Aufgabe fehlgeschlagen',
  'notify.failed.body': '{title}',
  'notify.denied': 'Systembenachrichtigungen werden vom Browser blockiert. Erlauben Sie sie in den Websiteeinstellungen.',
  'notify.unsupported': 'Dieser Browser unterstützt keine Systembenachrichtigungen',
  'settings.notify.title': 'Benachrichtigungen bei Abschluss',
  'settings.notify.description': 'Zeigt eine stille Systembenachrichtigung, wenn eine Session im Hintergrund der Seite endet',
  'settings.notify.attention.title': 'Benachrichtigungen bei Warten auf Sie',
  'settings.notify.attention.description': 'Zeigt eine Systembenachrichtigung mit Ton, wenn eine Session im Hintergrund der Seite auf Ihre Freigabe oder Antwort wartet',
  'settings.notify.failure.title': 'Benachrichtigungen bei Fehlschlag',
  'settings.notify.failure.description': 'Zeigt eine Systembenachrichtigung mit Ton, wenn eine Session im Hintergrund der Seite mit einem Fehler endet',
  'settings.notify.error': 'Speichern fehlgeschlagen. Bitte erneut versuchen.',
}

/** Russian dictionary. */
export const ru: typeof zh = {
  'notify.completed.title': 'Задача завершена',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Требуется ваше внимание',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Задача завершилась ошибкой',
  'notify.failed.body': '{title}',
  'notify.denied': 'Системные уведомления заблокированы браузером. Разрешите их в настройках сайта.',
  'notify.unsupported': 'Этот браузер не поддерживает системные уведомления',
  'settings.notify.title': 'Уведомления о завершении задач',
  'settings.notify.description': 'Показывает беззвучное системное уведомление, когда сессия завершает работу при свёрнутой странице',
  'settings.notify.attention.title': 'Уведомления об ожидании',
  'settings.notify.attention.description': 'Показывает системное уведомление со звуком, когда сессия ждёт вашего одобрения или ответа при свёрнутой странице',
  'settings.notify.failure.title': 'Уведомления о сбоях задач',
  'settings.notify.failure.description': 'Показывает системное уведомление со звуком, когда сессия завершается с ошибкой при свёрнутой странице',
  'settings.notify.error': 'Не удалось сохранить. Повторите попытку.',
}

/** Portuguese dictionary. */
export const pt: typeof zh = {
  'notify.completed.title': 'Tarefa concluída',
  'notify.completed.body': '{title}',
  'notify.attention.title': 'Precisa da sua atenção',
  'notify.attention.body': '{title}',
  'notify.failed.title': 'Tarefa com falha',
  'notify.failed.body': '{title}',
  'notify.denied': 'As notificações do sistema estão bloqueadas pelo navegador. Permita-as nas configurações do site.',
  'notify.unsupported': 'Este navegador não suporta notificações do sistema',
  'settings.notify.title': 'Notificações de conclusão de tarefas',
  'settings.notify.description': 'Mostra uma notificação do sistema silenciosa quando uma sessão para de executar com a página em segundo plano',
  'settings.notify.attention.title': 'Notificações de espera',
  'settings.notify.attention.description': 'Mostra uma notificação do sistema com som quando uma sessão precisa da sua aprovação ou resposta com a página em segundo plano',
  'settings.notify.failure.title': 'Notificações de falha de tarefas',
  'settings.notify.failure.description': 'Mostra uma notificação do sistema com som quando uma sessão termina com falha com a página em segundo plano',
  'settings.notify.error': 'Não foi possível salvar. Tente novamente.',
}

/** Locale keys owned by this namespace. */
export type SessionNotifyKey = keyof typeof zh
