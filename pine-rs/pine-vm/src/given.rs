// SPDX-License-Identifier: AGPL-3.0-only

//! What the host sets of a run besides the script: the values of its settings
//! dialog. A program is compiled without them and runs with any.

use std::collections::HashMap;
use std::rc::Rc;

use crate::ir::InputMeta;
use crate::Value;

#[derive(Debug, Default, Clone)]
pub struct Given {
    /// `context.inputs`: the value of an input, by the id of its site (`in_N`).
    pub inputs: HashMap<Rc<str>, Value>,
    /// `context._propOverrides`: the settings of the declaration it replaces.
    pub settings: Vec<(String, Value)>,
}

impl Given {
    /// The values of a dialog by key, for the inputs of a script (`xt` of the
    /// bundle: the value under the site's id, its variable's name or its title).
    pub fn set_inputs(&mut self, inputs: &[InputMeta], values: &[(String, Value)]) {
        for input in inputs {
            let value = |name: &String| values.iter().find(|(k, _)| k == name);
            if let (Some(id), Some((_, v))) =
                (input.names.first(), input.names.iter().find_map(value))
            {
                self.inputs.insert(Rc::from(id.as_str()), v.clone());
            }
        }
    }

    pub fn setting(&self, name: &str) -> Option<&Value> {
        self.settings
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v)
    }
}
