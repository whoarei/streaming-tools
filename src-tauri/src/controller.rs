use crate::{
    media::{Media, Plan},
    monitor::{FrameReader, Logs, Progress},
    process::Tools,
    session::Session,
    settings::{Conflict, Endpoint, Protocol, Settings},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct Check {
    pub endpoints: Vec<Endpoint>,
    pub conflicts: Vec<Conflict>,
    pub plan: Option<Plan>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub active: Option<Settings>,
    pub id: Option<String>,
    pub elapsed: f64,
    pub progress: Progress,
    pub plan: Option<Plan>,
    pub endpoints: Vec<Endpoint>,
    pub error: Option<String>,
    pub ended: bool,
}

pub struct Controller {
    pub tools: Tools,
    pub logs: Logs,
    pub media: Option<Media>,
    pub session: Option<Session>,
    error: Option<String>,
    ended: bool,
}

impl Controller {
    pub fn new(root: PathBuf) -> Self {
        let logs = Logs::default();
        logs.info("流光推流台已就绪。关闭主窗口将停止本次推流。");
        Self {
            tools: Tools { root },
            logs,
            media: None,
            session: None,
            error: None,
            ended: false,
        }
    }

    pub fn select(&mut self, path: Option<&Path>) -> Result<Media> {
        ensure!(self.session.is_none(), "请先停止推流，再更换视频。");
        let file = path
            .map(Path::to_owned)
            .unwrap_or_else(|| self.tools.sample());
        let source = Media::load(&self.tools, &file);
        if let Err(e) = &source {
            self.logs.error(&format!("{e:#}"));
        }
        let source = source?;
        self.logs.info(&format!(
            "已载入 {} · {} × {}",
            source.name, source.width, source.height
        ));
        self.media = Some(source.clone());
        self.error = None;
        self.ended = false;
        Ok(source)
    }

    pub fn check(&self, config: &Settings) -> Result<Check> {
        config.validate()?;
        let conflicts = config.conflicts(self.session.as_ref().map(|s| &s.config));
        Ok(Check {
            endpoints: config.endpoints(),
            plan: self.media.as_ref().map(|m| Plan::new(m, config)),
            conflicts,
        })
    }

    pub fn start(&mut self, config: Settings) -> Result<()> {
        // Validate *before* stopping a healthy stream. A conflicting port or
        // missing file should never take down another client's working feed.
        let check = self.check(&config)?;
        if let Some(issue) = check.conflicts.first() {
            bail!("{}", issue.reason);
        }
        let media = self.media.as_ref().context("请先选择视频。")?;
        media.check()?;
        if self.session.as_ref().is_some_and(|s| s.config == config) {
            return Ok(());
        }
        let previous = self.session.take().map(|s| s.config);
        self.ended = false;
        self.error = None;
        self.logs.info(if previous.is_some() {
            "正在应用新设置并重启推流。"
        } else {
            "正在启动推流。"
        });
        match Session::launch(&self.tools, media, config, &self.logs) {
            Ok(session) => self.session = Some(session),
            Err(err) => {
                self.logs.error(&format!("{err:#}"));
                if let Some(old) = previous {
                    match Session::launch(&self.tools, media, old, &self.logs) {
                        Ok(session) => {
                            self.session = Some(session);
                            self.logs.info("新设置启动失败，已恢复原设置。");
                            bail!("新设置启动失败，已恢复原设置。{err:#}");
                        }
                        Err(recovery) => {
                            let detail =
                                format!("新设置启动失败。{err:#} 恢复原设置时出错。{recovery:#}");
                            self.logs.error(&detail);
                            self.error = Some(detail.clone());
                            bail!("{detail}");
                        }
                    }
                }
                self.error = Some(format!("{err:#}"));
                return Err(err);
            }
        }
        Ok(())
    }

    pub fn stop(&mut self) {
        if self.session.take().is_some() {
            self.logs.info("推流已停止，已释放端口。");
        }
        self.ended = false;
        self.error = None;
    }

    pub fn tick(&mut self) {
        if let Some(session) = self.session.as_mut() {
            match session.tick(&self.logs) {
                Ok(false) => {}
                Ok(true) => {
                    self.session = None;
                    self.ended = true;
                    self.logs.info("视频播放完毕，已自动停止。");
                }
                Err(err) => {
                    self.session = None;
                    let msg = format!("{err:#}");
                    self.logs.error(&msg);
                    self.error = Some(msg);
                }
            }
        }
    }

    pub fn status(&self) -> Status {
        let live = self.session.as_ref();
        Status {
            active: live.map(|s| s.config.clone()),
            id: live.map(|s| s.id.clone()),
            elapsed: live.map_or(0., |s| s.started.elapsed().as_secs_f64()),
            progress: live.map(Session::progress).unwrap_or_default(),
            plan: live.map(|s| s.plan.clone()),
            endpoints: live.map(|s| s.config.endpoints()).unwrap_or_default(),
            error: self.error.clone(),
            ended: self.ended,
        }
    }

    pub fn preview(&mut self, id: &str) -> Result<Option<FrameReader>> {
        self.session
            .as_mut()
            .filter(|session| session.id == id)
            .map(|session| session.preview(&self.tools, &self.logs))
            .transpose()
    }

    pub fn player(&mut self, protocol: Protocol) -> Result<()> {
        self.session
            .as_mut()
            .context("请先开始推流。")?
            .player(&self.tools, protocol)
    }
}
