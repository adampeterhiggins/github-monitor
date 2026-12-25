//! The one list of what agents can do, shared by the command line, the MCP
//! server and the page that answers. See src/lib/agent/tools.json.
use serde::Deserialize;
use serde_json::{Map, Value};

const TOOLS: &str = include_str!("../../../src/lib/agent/tools.json");

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    /// The MCP tool name, and the method sent to the app.
    pub name: String,
    /// The same thing on the command line.
    pub command: String,
    /// The properties bare arguments fill in, in order.
    #[serde(default)]
    pub positional: Vec<String>,
    pub title: String,
    pub description: String,
    pub read_only: bool,
    /// Whether it can lose something that is not simply set back.
    #[serde(default)]
    pub destructive: bool,
    /// JSON Schema of the arguments.
    pub input: Value,
}

impl Tool {
    pub fn properties(&self) -> &Map<String, Value> {
        self.input["properties"].as_object().expect("every tool has properties")
    }

    pub fn required(&self) -> impl Iterator<Item = &str> {
        self.input["required"].as_array().into_iter().flatten().filter_map(Value::as_str)
    }
}

pub fn all() -> Vec<Tool> {
    serde_json::from_str(TOOLS).expect("tools.json is checked by the tests")
}
