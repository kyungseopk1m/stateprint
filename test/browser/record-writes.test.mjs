import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { ConcurrentEditError } from '../../dist/concurrent.js';
import { capture, leftover, replay, SaveRejected } from '../../dist/record.js';

async function editor(
  t,
  mode,
  { conflictAt, fixedResponse, revertTitle, afterSave, titleKey = 'title', redirect = 303, landing = '/' } = {},
) {
  let row = { title: 'Draft', notes: 'One\nTwo' };
  let writes = 0;
  let readsAfterSave = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/thanks') return res.end('<iframe src="/"></iframe>');
      if (req.url === '/failed') return res.writeHead(500).end();
      if (req.url === '/again') return res.writeHead(302, { Location: '/' }).end();
      if (afterSave && writes === 3 && req.url === '/') row = afterSave(++readsAfterSave, row);
      res.setHeader('Content-Type', 'text/html');
      return res.end(`<form method="post" enctype="${mode}">
        <input data-testid="heading" data-name="acc-title" name="${titleKey}" value="${row.title}">
        <textarea name="notes">${row.notes}</textarea>
        <button>Save</button></form>`);
    }
    const attempt = ++writes;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = new Response(Buffer.concat(chunks), { headers: req.headers });
    if (mode === 'json') {
      if (attempt === conflictAt) return res.writeHead(412).end();
      const changes = fixedResponse ?? (await body.json());
      row = req.method === 'PATCH' ? { ...row, ...changes } : changes;
      if (revertTitle && attempt === 4) row.title = 'Final';
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify(row));
    }
    const fields = await body.formData();
    row = { title: fields.get(titleKey), notes: fields.get('notes') };
    const location = typeof landing === 'function' ? landing(attempt) : landing;
    res.writeHead(redirect, { Location: location });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const edit = async (page) => {
    await page.getByTestId('heading').fill('Final');
    await page.locator('textarea').fill('Three\nFour');
    await page.getByRole('button', { name: 'Save' }).click();
  };
  return { context, url, edit, read: () => row, writes: () => writes };
}

for (const type of ['multipart/form-data', 'application/x-www-form-urlencoded']) {
  test('matches multiline fields across capture and replay in ' + type, async (t) => {
    const { context, url, edit, read } = await editor(t, type);
    const { recording } = await capture(context, url, edit, undefined, read);
    assert.equal(recording.buttonCss, undefined);
    assert.equal(recording.fields[0].css, 'input[name="title"]');
    assert.deepEqual(recording.keys, ['title', 'notes']);
    await replay(context, recording, 'serial:first', undefined, read);
    assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
  });
}

async function editSecond(page) {
  await page.getByTestId('heading').fill('Final');
  await page.locator('textarea').fill('Three\nFour');
  await page.locator('form > :last-child').click();
}

for (const [attribute, control] of [
  ['id', '<input type="submit" data-testid="secret-key" id="save-bottom" value="Save">'],
  ['data-testid', '<button data-testid="save-bottom"><span>Save</span></button>'],
]) {
  test('keeps the demonstrated Save by ' + attribute + ' when buttons move', async (t) => {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    let visits = 0;
    const open = (page) =>
      page.locator('button').evaluate(
        (other, { control, first }) => {
          other.addEventListener('click', () => {
            other.form.elements.namedItem('title').value = 'Wrong';
          });
          other.insertAdjacentHTML(first ? 'afterend' : 'beforebegin', control);
        },
        { control, first: ++visits === 1 },
      );
    const { recording } = await capture(context, url, editSecond, open, read);
    assert.equal(recording.button, 'Save');
    assert.match(recording.buttonCss, new RegExp(attribute + '="save-bottom"'));
    await replay(context, JSON.parse(JSON.stringify(recording)), 'serial:first', open, read);
    assert.equal(writes(), 3);
    assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
  });
}

test('stops after the demonstration if neither Save has a usable marker', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((other) => {
      other.id = 'duplicate';
      other.after(other.cloneNode(true));
      other.nextElementSibling.dataset.testid = 'private-token';
    });
  await assert.rejects(capture(context, url, editSecond, open, read), (error) => {
    assert.match(error.message, /multiple buttons/i);
    assert.doesNotMatch(error.message, /private-token/);
    return true;
  });
  assert.equal(writes(), 1);
});

test('does not switch to another Save when the recorded button changes', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((other) => {
      other.insertAdjacentHTML('afterend', '<button id="chosen">Save</button>');
    });
  const { recording } = await capture(context, url, editSecond, open, read);
  for (const change of ['missing', 'renamed', 'duplicate']) {
    const changed = async (page) => {
      await open(page);
      await page.locator('#chosen').evaluate((button, change) => {
        if (change === 'missing') button.remove();
        if (change === 'renamed') button.setAttribute('aria-label', 'Archive');
        if (change === 'duplicate') button.before(button.cloneNode(true));
      }, change);
    };
    await assert.rejects(replay(context, recording, 'serial:first', changed, read), /recorded Save button/);
    assert.equal(writes(), 1);
  }
  const changeOnEdit = async (page) => {
    await open(page);
    await page.locator('textarea').evaluate((notes) => {
      notes.oninput = () => document.querySelector('#chosen').remove();
    });
  };
  await assert.rejects(replay(context, recording, 'stale:first', changeOnEdit, read), /recorded Save button/);
  assert.equal(writes(), 2);
  assert.deepEqual(read(), { title: 'Draft', notes: 'Three\r\nFour' });
});

test('ignores hidden Save buttons, tabs and buttons with different accessible names', async (t) => {
  const { context, url, read } = await editor(t, 'application/x-www-form-urlencoded');
  await context.addInitScript(() => {
    const check = Element.prototype.checkVisibility;
    Element.prototype.checkVisibility = function (options) {
      return check.call(this, { checkVisibilityCSS: options?.checkVisibilityCSS });
    };
  });
  const open = (page) =>
    page.locator('form').evaluate((form) => {
      form.insertAdjacentHTML(
        'beforeend',
        '<button style="visibility:hidden">Save</button><div hidden><button>Save</button></div><button role="tab">Save</button>' +
          '<button aria-label="Save address">Save</button>',
      );
    });
  const submit = async (page) => {
    await page.getByTestId('heading').fill('Final');
    await page.locator('textarea').fill('Three\nFour');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  const { recording } = await capture(context, url, submit, open, read);
  assert.equal(recording.buttonCss, undefined);
  await replay(context, recording, 'serial:first', open, read);
});

test('checks the button again when reopening the demonstrated edit', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  let visits = 0;
  const open = (page) =>
    page.locator('button').evaluate((other, first) => {
      if (first) other.insertAdjacentHTML('afterend', '<button id="chosen">Save</button>');
      other.outerHTML = '<input type="button" value="Save">';
    }, ++visits === 1);
  await assert.rejects(capture(context, url, editSecond, open, read), /recorded Save button no longer/);
  assert.equal(writes(), 1);
});

test('uses the accessible name when another Save has an indirect label', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((other) => {
      other.setAttribute('aria-labelledby', 'action');
      other.textContent = 'Other';
      other.insertAdjacentHTML(
        'afterend',
        '<span id="action">Save</span><button id="chosen">Save</button>',
      );
    });
  const { recording } = await capture(context, url, editSecond, open, read);
  assert.match(recording.buttonCss, /chosen/);
  await assert.rejects(replay(context, recording, 'serial:first', undefined, read), /recorded Save button/);
  assert.equal(writes(), 1);
});

test('waits for the marked Save to appear when reopening', async (t) => {
  const { context, url, read } = await editor(t, 'application/x-www-form-urlencoded');
  let visits = 0;
  const open = (page) =>
    page.locator('button').evaluate((other, first) => {
      other.innerHTML = '<img alt="Save">';
      const add = () => other.insertAdjacentHTML('afterend', '<button id="chosen">Save</button>');
      if (first) add();
      else setTimeout(add, 500);
    }, ++visits === 1);
  const { recording } = await capture(context, url, editSecond, open, read);
  assert.match(recording.buttonCss, /chosen/);
});

test('stops if the original marker and the only Save now point to different buttons', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  let visits = 0;
  const open = (page) =>
    page.locator('button').evaluate((button, first) => {
      button.outerHTML = '<input type="button" value="Apply" id="chosen" aria-label="Save">';
      const chosen = document.querySelector('#chosen');
      chosen.onclick = () => chosen.form.requestSubmit();
      if (!first) {
        chosen.removeAttribute('aria-label');
        chosen.insertAdjacentHTML('afterend', '<button>Save</button>');
      }
    }, ++visits === 1);
  await assert.rejects(capture(context, url, editSecond, open, read), /recorded Save button no longer/);
  assert.equal(writes(), 1);
});

for (const id of ['ember15', '_r_b_', ':ra:']) {
  test('declines ambiguous Save buttons with generated ID ' + id, async (t) => {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = (page) =>
      page.locator('button').evaluate((other, id) => {
        const target = other.cloneNode(true);
        target.id = id;
        other.after(target);
      }, id);
    await assert.rejects(capture(context, url, editSecond, open, read), /Multiple buttons/);
    assert.equal(writes(), 1);
  });
}

test('keeps a stable marker when only one of two Save buttons is visible', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((other) => {
      other.hidden = true;
      other.insertAdjacentHTML('afterend', '<button id="chosen">Save</button>');
    });
  const { recording } = await capture(context, url, editSecond, open, read);
  await assert.rejects(replay(context, recording, 'serial:first', undefined, read), /recorded Save/);
  assert.equal(writes(), 1);
});

test('keeps the selector when the only visible Save appears after editing', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((other) => {
      other.hidden = true;
      other.form.oninput = () => {
        if (!document.querySelector('#chosen'))
          other.insertAdjacentHTML('afterend', '<button id="chosen">Save</button>');
      };
    });
  const { recording } = await capture(context, url, edit, open, read);
  assert.match(recording.buttonCss, /chosen/);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('stops before a different Save replaces the only recorded button', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((button) => {
      button.id = 'save-profile';
    });
  const { recording } = await capture(context, url, edit, open, read);
  await assert.rejects(replay(context, recording, 'serial:first', undefined, read), /recorded Save/);
  assert.equal(writes(), 1);
});

for (const markup of [
  '<button>Save <span hidden>Saving…</span></button>',
  '<button>Save <span aria-hidden="true">↓</span></button>',
  '<button aria-labelledby="action">Confirm</button><span id="action">Save</span>',
  '<input type="image" alt="Save">',
]) {
  test('stops on a second Save present only during editing: ' + markup, async (t) => {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const edit = async (page) => {
      await page.locator('button').evaluate((button, markup) => {
        button.innerHTML = '<img alt="Disk">Save';
        button.insertAdjacentHTML('beforebegin', markup);
      }, markup);
      await editSecond(page);
    };
    await assert.rejects(capture(context, url, edit, undefined, read), /Multiple buttons/);
    assert.equal(writes(), 1);
  });
}

async function conflictingNames(page) {
  await page.locator('button').evaluate((button) => {
    button.innerHTML = '<i></i> Save';
    button.insertAdjacentHTML(
      'beforebegin',
      '<style>i::before { content: "X" }</style><button><svg aria-label="Save"></svg></button>',
    );
    button.previousElementSibling.onclick = () => {
      button.form.elements.namedItem('title').value = 'Wrong';
    };
  });
}

test('rejects a different button with the recorded accessible name on reopen', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  await assert.rejects(
    capture(context, url, editSecond, conflictingNames, read),
    /recorded Save button/,
  );
  assert.equal(writes(), 1);
  assert.equal(read().title, 'Final');
});

test('checks the unmarked button after filling and before replaying an older recording', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  assert.equal(recording.buttonCss, undefined);
  await assert.rejects(
    replay(context, recording, 'serial:first', conflictingNames, read),
    /recorded Save button/,
  );
  assert.equal(writes(), 1);
  assert.equal(read().title, 'Final');
});

async function groupedForm(page) {
  await page.locator('form').evaluate((form) => {
    const group = document.createElement('fieldset');
    group.append(...form.children);
    group.querySelector('button').type = 'submit';
    form.append(group);
    group.insertAdjacentHTML('beforebegin', '<fieldset><button type="submit">Save</button></fieldset>');
    form.querySelector('button').onclick = () => {
      form.elements.namedItem('title').value = 'Wrong';
    };
  });
}

test('rechecks the fieldset before the second stale save', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, editSecondInGroup, groupedForm, read);
  assert.equal(recording.buttonScope, 'fieldset');
  const override = async (page) => {
    await groupedForm(page);
    await page.locator('textarea').evaluate((field) => {
      field.oninput = () => {
        field.closest('fieldset').querySelector('button').setAttribute('name', 'archive');
      };
    });
  };
  await assert.rejects(replay(context, recording, 'stale:first', override, read), /recorded Save/);
  assert.equal(writes(), 2);
  assert.deepEqual(read(), { title: 'Draft', notes: 'Three\r\nFour' });
});

test('replays the recorded fieldset even if the sections move', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, editSecondInGroup, groupedForm, read);
  const open = async (page) => {
    await groupedForm(page);
    await page.locator('form').evaluate((form) => form.append(form.firstElementChild));
  };
  await replay(context, JSON.parse(JSON.stringify(recording)), 'serial:first', open, read);
  assert.equal(writes(), 3);
  assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
});

for (const change of ['split fields', 'different submit', 'extra submit']) {
  test('declines a fieldset with ' + change, async (t) => {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = async (page) => {
      await groupedForm(page);
      await page.locator('fieldset').last().evaluate((group, change) => {
        const save = group.querySelector('button');
        if (change === 'split fields') group.before(group.querySelector('input'));
        if (change === 'different submit') save.setAttribute('formaction', '/');
        if (change === 'extra submit') group.prepend(save.cloneNode(true));
      }, change);
    };
    await assert.rejects(capture(context, url, editSecondInGroup, open, read), /Multiple buttons/);
    assert.equal(writes(), 1);
  });
}

async function editSecondInGroup(page) {
  await page.getByTestId('heading').fill('Final');
  await page.locator('textarea').fill('Three\nFour');
  await page.locator('fieldset button').last().click();
}

test('waits for the recorded fieldset button when another Save is always visible', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    await groupedForm(page);
    await page.locator('fieldset button').last().evaluate((button) => {
      button.hidden = true;
      button.form.oninput = () => {
        button.hidden = false;
      };
    });
  };
  const { recording } = await capture(context, url, editSecondInGroup, open, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('rechecks a new Save when validation replaces a disabled button', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = (page) =>
    page.locator('button').evaluate((button) => {
      button.form.oninput = () => {
        const next = button.cloneNode(true);
        button.disabled = true;
        setTimeout(() => button.replaceWith(next), 250);
      };
    });
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
  assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
});

test('does not click a pending submit that changes action before it is enabled', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = (page) =>
    page.locator('button').evaluate((button) => {
      button.form.oninput = () => {
        button.disabled = true;
        setTimeout(() => {
          button.setAttribute('aria-label', 'Archive');
          button.disabled = false;
        }, 250);
      };
    });
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Save/);
  assert.equal(writes(), 1);
});

test('uses the nearest fieldset when another fieldset contains the entire form', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    await groupedForm(page);
    await page.locator('form').evaluate((form) => {
      const wrapper = document.createElement('fieldset');
      wrapper.append(...form.children);
      form.append(wrapper);
      const target = wrapper.querySelector('textarea').closest('fieldset').querySelector('button');
      target.outerHTML = '<input type="submit" value="Save">';
    });
  };
  const submit = async (page) => {
    await page.getByTestId('heading').fill('Final');
    await page.locator('textarea').fill('Three\nFour');
    await page.locator('input[type=submit]').click();
  };
  const { recording } = await capture(context, url, submit, open, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('stops when leaving the edited field changes the button action', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = (page) =>
    page.getByTestId('heading').evaluate((field) => {
      field.onchange = () => {
        field.form.querySelector('button').setAttribute('aria-label', 'Archive');
      };
    });
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Save/);
  assert.equal(writes(), 1);
});

test('stops when leaving the field disables Save during the click', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = (page) =>
    page.locator('button').evaluate((button) => {
      button.form.onchange = () => {
        button.disabled = true;
      };
    });
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Save/);
  assert.equal(writes(), 1);
});

test('moves focus to Save without leaving the form', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('form').evaluate((form) => {
      form.addEventListener('focusout', (event) => {
        if (event.target.matches('input, textarea') && !form.contains(event.relatedTarget))
          form.reset();
      });
    });
  const { recording } = await capture(context, url, edit, open, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
  assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
});

test('keeps checking Save after a locator handler clicks a different button', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = async (page) => {
    await page.locator('form').evaluate((form) => {
      const add = window.addEventListener.bind(window);
      window.addEventListener = (type, ...args) => {
        if (type === 'click') form.insertAdjacentHTML('afterend', '<button>Close</button>');
        add(type, ...args);
      };
    });
    await page.addLocatorHandler(
      page.getByRole('button', { name: 'Close' }),
      async (close) => {
        await close.click();
        await page.locator('form button').evaluate((button) => {
          button.textContent = 'Archive';
        });
      },
      { noWaitAfter: true, times: 1 },
    );
  };
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Save/);
  assert.equal(writes(), 1);
});

test('respects a Save that prevents blur to keep an inline edit', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) =>
    page.locator('button').evaluate((button) => {
      button.onmousedown = (event) => event.preventDefault();
      button.form.addEventListener('focusout', (event) => {
        if (event.relatedTarget === button) button.form.reset();
      });
    });
  const { recording } = await capture(context, url, edit, undefined, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
  assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
});

for (const change of ['action', 'value']) {
  test('blocks a click if mousedown changes the ' + change, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const { recording } = await capture(context, url, edit, undefined, read);
    const open = (page) =>
      page.locator('button').evaluate((button, change) => {
        button.onmousedown = () => {
          if (change === 'action') {
            document.body.click();
            button.textContent = 'Archive';
          } else button.form.reset();
        };
      }, change);
    await assert.rejects(replay(context, recording, 'serial:first', open, read), /field values/);
    assert.equal(writes(), 1);
    assert.equal(read().title, 'Final');
  });
}

function extraPost(page) {
  return page.evaluate(() =>
    fetch('/private?token=secret', {
      method: 'POST',
      body: new URLSearchParams({ title: 'Final', notes: 'Three\nFour' }),
    }).then((response) => response.status),
  );
}

for (const early of [false, true]) {
  test('describes writes across a form navigation with early write ' + early, async (t) => {
    const { context, url, edit, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const submit = async (page) => {
      if (early) await extraPost(page);
      await Promise.all([page.waitForEvent('framenavigated'), edit(page)]);
      await extraPost(page);
    };
    await assert.rejects(capture(context, url, submit), (error) => {
      assert.match(error.message, /POST after click, POST after navigation/);
      if (early) assert.match(error.message, /3 writes .*POST before click/);
      else assert.match(error.message, /2 writes .*POST after click/);
      assert.doesNotMatch(error.message, /secret|private|Final|Three|127\.0\.0\.1/);
      return true;
    });
    assert.equal(writes(), early ? 3 : 2);
  });
}

test('limits the write summary and ignores subframe navigation', async (t) => {
  const { context, url, edit, writes } = await editor(t, 'json');
  const submit = async (page) => {
    await streamed(page);
    await edit(page);
    await page.evaluate(async () => {
      const frame = document.createElement('iframe');
      const loaded = new Promise(resolve => { frame.onload = resolve; });
      frame.srcdoc = 'test';
      document.body.append(frame);
      await loaded;
      for (let i = 0; i < 4; i++) {
        await fetch('/private', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      }
    });
  };
  await assert.rejects(capture(context, url, submit), (error) => {
    assert.match(error.message, /5 writes \(PUT after click, (PATCH after click, ){3}…\)/);
    assert.doesNotMatch(error.message, /private|Final|Three/);
    return true;
  });
  assert.equal(writes(), 5);
});

test('stops on a write while verifying the demonstration in a fresh editor', async (t) => {
  const { context, url, edit, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    if (writes() !== 1) return;
    await page.getByTestId('heading').evaluate((input) => {
      input.value = '';
      setTimeout(async () => {
        await fetch('/extra', {
          method: 'POST',
          body: new URLSearchParams({ title: 'Final', notes: 'Three\nFour' }),
        });
        input.value = input.defaultValue;
      }, 100);
    });
  };
  await assert.rejects(capture(context, url, edit, open), /Unexpected write/);
  assert.equal(writes(), 2);
});

test('stops on a write from the last editor even when stored values match', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const reader = async () => {
    await extraPost(context.pages()[0]);
    return read();
  };
  await assert.rejects(leftover(context, recording, undefined, reader), /Unexpected write/);
  assert.equal(writes(), 2);
  assert.equal(context.pages().length, 0);
});

for (const side of ['first', 'second']) {
  test('requires a stable unchanged pair and an explicit rejection: ' + side, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = (page) => page.route(url, async (route) => {
      if (route.request().method() === 'POST' && writes() === 2)
        return route.fulfill({ status: 200, contentType: 'text/html', body: '<div role="alert">Stale</div>' });
      await route.continue();
    });
    const { recording } = await capture(context, url, edit, open, read);
    const scenario = 'stale:' + side;
    const seen = [];
    const isRejected = async (response) => {
      seen.push(response.status());
      return (await response.text()) === '<div role="alert">Stale</div>';
    };
    await assert.rejects(replay(context, recording, scenario, open, undefined, undefined, { isRejected }),
      /read helper/);
    await assert.rejects(replay(context, recording, scenario, open, read, undefined, { isRejected }), (e) => {
      assert.ok(e instanceof SaveRejected);
      assert.equal(e.code, 'SECOND_SAVE_MISMATCH');
      assert.equal(e.scenario, scenario);
      assert.deepEqual(e.mismatch.observed, side === 'first'
        ? ['original', 'demonstrated'] : ['demonstrated', 'original']);
      return true;
    });
    assert.deepEqual(seen, [200]);
    assert.equal(writes(), 2);
  });
}

test('reports the form POST status when the redirect leads to a different value', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded', {
    afterSave: () => ({ title: 'Draft', notes: 'Three\nFour' }),
  });
  const { recording } = await capture(context, url, edit, undefined, read);
  await assert.rejects(replay(context, recording, 'stale:first', undefined, read), (error) => {
    assert.ok(error instanceof ConcurrentEditError);
    assert.equal(error.code, 'SECOND_SAVE_MISMATCH');
    assert.equal(error.confirmed, true);
    assert.deepEqual(error.fields, ['b']);
    assert.deepEqual(error.mismatch, {
      save: 2,
      httpStatus: 303,
      expected: ['original', 'original'],
      observed: ['original', 'demonstrated'],
    });
    return true;
  });
  assert.equal(writes(), 3);
});

test('checks a same-origin permanent form redirect against independent storage', async (t) => {
  const { context, url, edit, read } = await editor(t, 'application/x-www-form-urlencoded', {
    redirect: 301,
  });
  const { recording } = await capture(context, url, edit, undefined, read);
  assert.equal(recording.requiresReader, true);
  await replay(context, recording, 'serial:first', undefined, read);
  await assert.rejects(replay(context, recording, 'stale:first', undefined, read), /OVERWRITTEN/);
});

test('does not accept a permanent redirect without independent storage', async (t) => {
  const { context, url, edit } = await editor(t, 'application/x-www-form-urlencoded', {
    redirect: 301,
  });
  await assert.rejects(capture(context, url, edit), /read helper/);
});

for (const landing of ['/failed', '/again']) {
  test('requires a direct success after a permanent redirect to ' + landing, async (t) => {
    const { context, url, edit, read, writes } = await editor(
      t,
      'application/x-www-form-urlencoded',
      {
        redirect: 301,
        landing,
      },
    );
    await assert.rejects(capture(context, url, edit, undefined, read), /unique successful/);
    assert.equal(writes(), 1);
  });
}

test('rejects a successful permanent redirect to a different origin', async (t) => {
  const other = createServer((req, res) => res.end('Saved'));
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const { context, url, edit, read, writes } = await editor(
    t,
    'application/x-www-form-urlencoded',
    {
      redirect: 301,
      landing: 'http://127.0.0.1:' + other.address().port + '/',
    },
  );
  await assert.rejects(capture(context, url, edit, undefined, read), /unique successful/);
  assert.equal(writes(), 1);
});

test('rejects a failed permanent redirect during the second stale save', async (t) => {
  const { context, url, edit, read, writes } = await editor(
    t,
    'application/x-www-form-urlencoded',
    {
      redirect: 301,
      landing: (attempt) => (attempt === 3 ? '/failed' : '/'),
    },
  );
  const { recording } = await capture(context, url, edit, undefined, read);
  await assert.rejects(replay(context, recording, 'stale:first', undefined, read), /Write failed/);
  assert.equal(writes(), 3);
});

test('rejects a permanent redirect after a background POST', async (t) => {
  const { context, url, edit, read, writes } = await editor(
    t,
    'application/x-www-form-urlencoded',
    {
      redirect: 301,
    },
  );
  const background = (page) =>
    page.locator('form').evaluate((form) => {
      form.onsubmit = (event) => {
        event.preventDefault();
        fetch('/', { method: 'POST', body: new URLSearchParams(new FormData(form)) });
      };
    });
  await assert.rejects(capture(context, url, edit, background, read), /unique successful/);
  assert.equal(writes(), 1);
});

test('rejects duplicate multipart keys and file uploads', async (t) => {
  for (const extra of [
    '<input type="hidden" name="title" value="other">',
    '<input type="file" name="upload">',
  ]) {
    const { context, url, edit } = await editor(t, 'multipart/form-data');
    await assert.rejects(
      capture(context, url, edit, async (page) => {
        await page
          .locator('form')
          .evaluate((form, html) => form.insertAdjacentHTML('beforeend', html), extra);
        if (await page.locator('[type=file]').count())
          await page.locator('[type=file]').setInputFiles({
            name: 'a.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('example'),
          });
      }),
      /unique successful/,
    );
  }
});

async function streamed(page) {
  await page.locator('form').evaluate((form) => {
    form.onsubmit = async (event) => {
      event.preventDefault();
      const request = new Request('/', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      await fetch(request.clone());
    };
  });
}

test('requires independent storage checks when matching a streamed save response', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'json');
  const { recording } = await capture(context, url, edit, streamed, read);
  assert.equal(recording.matchedBy, 'response');
  await assert.rejects(replay(context, recording, 'serial:first', streamed), /read helper/);
  assert.equal(writes(), 1);
  await replay(context, recording, 'serial:first', streamed, read);
  await assert.rejects(replay(context, recording, 'stale:first', streamed, read), /OVERWRITTEN/);
});

for (const scenario of ['stale:first', 'stale:second']) {
  test('stops when a suspected overwrite disappears on the next read: ' + scenario, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'json', {
      afterSave: (count, row) => (count === 1 ? row : { title: 'Draft', notes: 'One\nTwo' }),
    });
    const { recording } = await capture(context, url, edit, streamed, read);
    await assert.rejects(
      replay(context, recording, scenario, streamed, read),
      /changed during confirmation/,
    );
    assert.deepEqual(read(), { title: 'Draft', notes: 'One\nTwo' });
    assert.equal(writes(), 3);
  });
}

for (const scenario of ['serial:first', 'stale:second']) {
  test('rejects a loss first visible after the editors close: ' + scenario, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'json', {
      afterSave: (count) => {
        if (count <= 2) return { title: 'Draft', notes: 'One\nTwo' };
        return scenario === 'serial:first'
          ? { title: 'Final', notes: 'One\nTwo' }
          : { title: 'Draft', notes: 'Three\nFour' };
      },
    });
    const { recording } = await capture(context, url, edit, streamed, read);
    await assert.rejects(replay(context, recording, scenario, streamed, read), /changed after closing/);
    assert.equal(writes(), 3);
  });
}

test('rechecks a delayed loss after closing the editors without extra writes', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'json', {
    afterSave: (count) => ({ title: count === 1 ? 'Draft' : 'Final', notes: 'One\nTwo' }),
  });
  const { recording } = await capture(context, url, edit, streamed, read);
  const titles = [];
  const reader = () => {
    if (writes() === 3) titles.push(read().title);
    return read();
  };
  await assert.rejects(replay(context, recording, 'stale:first', streamed, reader), {
    code: 'OVERWRITTEN',
    phase: 'confirmation',
  });
  assert.deepEqual(titles, ['Draft', 'Final', 'Final', 'Final']);
  assert.equal(writes(), 3);
});

test('stops if an editor fails to close after an apparent loss', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'json');
  const { recording } = await capture(context, url, edit, streamed, read);
  const open = async (page) => {
    await streamed(page);
    page.once('request', () => {
      page.close = async () => { throw new Error('close failed'); };
    });
  };
  await assert.rejects(replay(context, recording, 'stale:first', open, read), /close both editors/);
  assert.equal(writes(), 3);
});

test('does not trust a streamed save response alone', async (t) => {
  const { context, url, edit, read } = await editor(t, 'json');
  const original = read();
  await assert.rejects(
    capture(context, url, edit, streamed, () => original),
    /disagree/,
  );
});

test('explains how to check a streamed save without exposing the values', async (t) => {
  const { context, url, edit } = await editor(t, 'json');
  await assert.rejects(capture(context, url, edit, streamed), (error) => {
    assert.match(error.message, /JSON request body unavailable.*read helper/);
    assert.doesNotMatch(error.message, /Final|Draft|One|Three/);
    return true;
  });
});

test('recognizes a conflict on an already identified streamed endpoint', async (t) => {
  const { context, url, edit, read } = await editor(t, 'json', { conflictAt: 3 });
  const { recording } = await capture(context, url, edit, streamed, read);
  await assert.rejects(replay(context, recording, 'stale:first', streamed, read), {
    status: 412,
    phase: 'second-save',
  });
});

for (const body of [undefined, '{}']) {
  test(
    'ignores a matching response to an ' + (body ? 'observable mismatch' : 'empty request'),
    async (t) => {
      const { context, url, edit, read } = await editor(t, 'json', {
        fixedResponse: { title: 'Final', notes: 'Three\nFour' },
      });
      const open = (page) =>
        page.locator('form').evaluate((form, data) => {
          form.onsubmit = (event) => {
            event.preventDefault();
            fetch('/', {
              method: 'POST',
              body: data,
              headers: { 'content-type': 'application/json' },
            });
          };
        }, body);
      await assert.rejects(capture(context, url, edit, open, read), /unique successful/);
    },
  );
}

function namedEditor(mode) {
  let visits = 0;
  const open = (page) =>
    page.locator('form').evaluate(
      (form, { mode, visit }) => {
        const fields = [...form.querySelectorAll('input,textarea')];
        for (const field of fields) {
          field.dataset.name = field.name;
          if (mode !== 'absent') {
            const stable = ['stable', 'duplicate', 'missing'].includes(mode);
            field.id = (stable ? 'stable-' : 'visit-' + visit) + field.name;
          }
          field.removeAttribute('name');
          field.removeAttribute('data-testid');
        }
        if (visit === 2) {
          if (mode === 'duplicate')
            form.insertAdjacentHTML('beforeend', '<input data-name="title">');
          if (mode === 'changed type') fields[0].type = 'email';
          if (mode === 'missing') delete fields[0].dataset.name;
          if (mode === 'delayed' || mode === 'late') {
            fields[0].remove();
            setTimeout(() => form.prepend(fields[0]), 300);
          }
          if (mode === 'recycled' || mode === 'delayed')
            form.insertAdjacentHTML('beforeend', '<input id="visit-1title" value="Final">');
        }
        form.onsubmit = (event) => {
          event.preventDefault();
          const row = Object.fromEntries(fields.map((f) => [f.dataset.name, f.value]));
          fetch('/', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(row),
          });
        };
      },
      { mode, visit: ++visits },
    );
  const edit = async (page) => {
    await page.locator('input').fill('Final');
    await page.locator('textarea').fill('New notes');
    await page.getByRole('button').click();
  };
  return { open, edit };
}

for (const mode of ['absent', 'dynamic', 'stable', 'late']) {
  test('records named fields when IDs are ' + mode, async (t) => {
    const { context, url, read } = await editor(t, 'json');
    const { open, edit } = namedEditor(mode);
    const { recording } = await capture(context, url, edit, open, read);
    assert.deepEqual(
      recording.fields.map((field) => field.css),
      mode === 'stable'
        ? ['input[id="stable-title"]', 'textarea[id="stable-notes"]']
        : ['input[data-name="title"]', 'textarea[data-name="notes"]'],
    );
    assert.doesNotMatch(JSON.stringify(recording), /visit-|alternate/);
    await assert.rejects(replay(context, recording, 'stale:first', open, read), /OVERWRITTEN/);
  });
}

for (const mode of ['recycled', 'delayed', 'duplicate', 'changed type']) {
  test('rejects ambiguous named fields: ' + mode, async (t) => {
    const { context, url, read, writes } = await editor(t, 'json');
    const { open, edit } = namedEditor(mode);
    await assert.rejects(capture(context, url, edit, open, read), /Ambiguous field/);
    assert.equal(writes(), 1);
  });
}

test('explains why a stable ID alone cannot confirm a missing data-name', async (t) => {
  const { context, url, read, writes } = await editor(t, 'json');
  const { open, edit } = namedEditor('missing');
  const setup = async (page) => {
    await open(page);
    page.setDefaultTimeout(1000);
  };
  await assert.rejects(capture(context, url, edit, setup, read), /Missing data-name field/);
  assert.equal(writes(), 1);
});

for (const mode of [
  'same edit',
  'no reader',
  'query',
  'body',
  'parallel',
  'method',
  'content type',
  'serial',
  'third',
  'unconfirmed',
  'reverted',
]) {
  test('checks the app retry after a conflict: ' + mode, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'json', {
      conflictAt: 3,
      revertTitle: mode === 'reverted',
    });
    const open = (page) =>
      page.locator('form').evaluate((form, mode) => {
        form.onsubmit = async (event) => {
          event.preventDefault();
          const changes = {};
          for (const field of form.elements)
            if (field.name && field.value !== field.defaultValue) changes[field.name] = field.value;
          const save = (url = '/', data = changes, method = 'PATCH', type = 'application/json') =>
            fetch(url, {
              method,
              headers: { 'content-type': type },
              body: JSON.stringify(data),
            });
          const response = save();
          if (mode === 'parallel' && changes.notes && !changes.title) return save();
          if ((await response).status !== 412) return;
          if (mode === 'method') return save('/', changes, 'PUT');
          if (mode === 'content type')
            return save('/', changes, 'PATCH', 'application/json; charset=utf-8');
          if (mode === 'body') return save('/', { ...changes, extra: '1' });
          await save(mode === 'query' ? '/?other' : '/');
          if (mode === 'third') await save();
        };
      }, mode);
    const reader =
      mode === 'no reader'
        ? undefined
        : () => {
            const row = read();
            return mode === 'unconfirmed' && writes() === 4 ? { ...row, title: 'Final' } : row;
          };
    const { recording } = await capture(context, url, edit, open, reader);
    const result = replay(
      context,
      recording,
      mode === 'serial' ? 'serial:first' : 'stale:first',
      open,
      reader,
    );
    if (mode === 'same edit') {
      assert.equal((await result).retriedAfter, 412);
      assert.deepEqual(read(), { title: 'Draft', notes: 'One\nTwo' });
    } else if (mode === 'reverted') {
      await assert.rejects(result, /Could not confirm both changes/);
      assert.deepEqual(read(), { title: 'Final', notes: 'One\nTwo' });
    } else {
      await assert.rejects(result, mode === 'unconfirmed' ? /disagree/ : /Unexpected write/);
    }
    assert.equal(writes(), mode === 'third' ? 5 : 4);
  });
}

for (const change of ['action', 'formaction', 'formmethod', 'click', 'submit']) {
  test('blocks a changed submission before sending it: ' + change, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const { recording } = await capture(context, url, edit, undefined, read);
    const open = (page) => page.locator('button').evaluate((button, change) => {
      if (change === 'submit') button.form.onsubmit = (event) => {
        event.stopPropagation();
        button.form.action = '/other';
      };
      else if (change === 'click') button.onclick = () => { button.form.action = '/other'; };
      else button.form.onchange = () => {
        if (change === 'action') button.form.action = '/other';
        else button.setAttribute(change, change === 'formmethod' ? 'get' : '/other');
      };
    }, change);
    await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Save/);
    assert.equal(writes(), 1);
  });
}

test('rejects an unknown scenario before opening a reset editor', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  await replay(context, recording, 'serial:first', undefined, read);
  await assert.rejects(replay(context, recording, 'stale:third', undefined, read), /scenario/);
  await assert.rejects(
    replay(context, recording, 'serial:first', undefined, read, ['original', 'original', 'original']),
    /starting values/,
  );
  assert.equal(writes(), 3);
});

test('checks stored fields after closing the last verification tab', async (t) => {
  const { context, url, edit, read } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = async (page) => {
    page.once('close', () => {
      setTimeout(() => { read().title = 'Other'; }, 75);
    });
  };
  await assert.rejects(leftover(context, recording, open, read), /changed/);
});

test('checks locator support before navigation or demonstration', async () => {
  let closed = false;
  const context = { newPage: async () => ({
    setDefaultTimeout() {},
    locator: () => ({}),
    goto: () => assert.fail('visited editor'),
    close: () => { closed = true; },
  }) };
  await assert.rejects(capture(context, 'http://localhost/', assert.fail), /Playwright 1\.34/);
  assert.equal(closed, true);
});

test('keeps native submission settings when form controls shadow them', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) => page.locator('form').evaluate((form) => {
    form.insertAdjacentHTML('beforeend',
      '<input type="hidden" name="action" value="edit"><input type="hidden" name="method" value="save">',
    );
  });
  const { recording } = await capture(context, url, edit, open, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
  assert.deepEqual(read(), { title: 'Draft', notes: 'One\r\nTwo' });
});

test('declines a scripted navigation without a native submitter after one save', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) => page.locator('button').evaluate((button) => {
    button.type = 'button';
    button.onclick = () => button.form.submit();
  });
  await assert.rejects(capture(context, url, edit, open, read), /native form POST/);
  assert.equal(writes(), 1);
});

test('rejects an inconsistent POST recording before opening the editor', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  await assert.rejects(
    replay(context, { ...recording, method: 'PATCH' }, 'serial:first', assert.fail, read),
    /Invalid recorded write destination/,
  );
  assert.equal(writes(), 1);
});

for (const mode of ['query', 'no submitter']) {
  test('declines an ambiguous POST navigation: ' + mode, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = (page) => page.locator('button').evaluate((button, mode) => {
      if (mode === 'query') button.form.action = '/save?id=42';
      else button.onclick = (event) => {
        event.preventDefault();
        button.form.requestSubmit();
      };
    }, mode);
    await assert.rejects(capture(context, url, edit, open, mode === 'query' ? undefined : read), /native form POST/);
    assert.equal(writes(), 1);
  });
}

test('does not replay a native POST when the new target has a query', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const mark = (page) => page.locator('button').evaluate((button) => { button.id = 'save'; });
  const { recording } = await capture(context, url, edit, mark, read);
  const open = async (page) => {
    await mark(page);
    await page.locator('form').evaluate((form) => { form.action = '/?id=43'; });
  };
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /form destination/);
  assert.equal(writes(), 1);
});

test('checks storage after the last replay tab closes', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = async (page) => {
    if (writes() === 3 && context.pages().length === 1)
      page.once('close', () => {
        setTimeout(() => { read().title = 'Other'; }, 75);
      });
  };
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /disagree/);
  assert.equal(writes(), 3);
});

for (const method of ['submit', 'requestSubmit', 'requestSubmit with original button']) {
  test('declines a cancelled submit followed by ' + method, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = (page) => page.locator('form').evaluate((form, method) => {
      form.onsubmit = async (event) => {
        event.preventDefault();
        form.onsubmit = null;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (method === 'requestSubmit with original button') form.requestSubmit(event.submitter);
        else form[method]();
      };
    }, method);
    await assert.rejects(capture(context, url, edit, open, read), /native form POST/);
    assert.equal(writes(), 1);
  });
}

for (const mode of ['hidden', 'removed', 'late path', 'late id', 'changed method', 'fetch']) {
  test('blocks a different record before sending the form: ' + mode, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const setup = (page) => page.locator('form').evaluate((form) => {
      form.insertAdjacentHTML('beforeend', '<input type="hidden" name="profile[id]" value="fixture-42">');
    });
    const { recording } = await capture(context, url, edit, setup, read);
    assert.ok(!JSON.stringify(recording).includes('fixture-42'));
    const open = async (page) => {
      await setup(page);
      await page.locator('form').evaluate((form, mode) => {
        const id = form.querySelector('input[type=hidden]');
        if (mode === 'hidden') id.value = 'fixture-43';
        if (mode === 'removed') id.remove();
        if (mode === 'hidden' || mode === 'removed') return;
        form.onsubmit = async (event) => {
          event.preventDefault();
          await new Promise((done) => setTimeout(done, 15));
          if (mode === 'late path') form.action = '/other';
          if (mode === 'late id') id.value = 'fixture-43';
          if (mode === 'changed method') form.method = 'get';
          if (mode === 'fetch') return fetch('/other', { method: 'POST', body: new FormData(form) });
          form.submit();
        };
      }, mode);
    };
    await assert.rejects(replay(context, JSON.parse(JSON.stringify(recording)), 'serial:first', open, read),
      ['hidden', 'removed', 'late id'].includes(mode)
        ? /submitted ID fields changed/
        : /Blocked a form submission with an unexpected/);
    assert.equal(writes(), 1);
  });
}

for (const type of ['multipart/form-data', 'application/x-www-form-urlencoded']) {
  test('keeps stable IDs and accepts rotating CSRF fields in ' + type, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, type);
    let visits = 0;
    const open = (page) => page.locator('form').evaluate((form, visit) => {
      form.insertAdjacentHTML('beforeend',
        '<input type="hidden" name="id" value="fixture-42">' +
        '<input type="hidden" name="_csrf" value="nonce-' + visit + '">',
      );
    }, ++visits);
    const { recording } = await capture(context, url, edit, open, read);
    assert.match(recording.formIdentity, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(recording), /fixture-42|nonce-/);
    const legacy = { ...recording };
    delete legacy.formIdentity;
    await assert.rejects(replay(context, legacy, 'serial:first', open, read), /Record the edit again/);
    assert.equal(writes(), 1);
    await replay(context, JSON.parse(JSON.stringify(recording)), 'serial:first', open, read);
    assert.equal(writes(), 3);
  });
}

test('allows extra time for a write on verification tab close', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = async (page) => {
    page.once('close', () => {
      setTimeout(() => { read().title = 'Late'; }, 450);
    });
  };
  await assert.rejects(leftover(context, { ...recording, settleMs: 750 }, open, read), /changed/);
  assert.equal(writes(), 1);
});

for (const options of [{ titleKey: 'tax_id' }, { landing: '/thanks' }]) {
  test('accepts a native save with ' + JSON.stringify(options), async (t) => {
    const { context, url, edit, writes } = await editor(t, 'application/x-www-form-urlencoded', options);
    const { recording } = await capture(context, url, edit);
    await replay(context, recording, 'serial:first');
    assert.equal(writes(), 3);
  });
}

for (const helper of [true, false]) {
  test('waits for a late write in replay, reader=' + helper, async (t) => {
    const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const reader = helper ? read : undefined;
    const { recording } = await capture(context, url, edit, undefined, reader);
    let checks = 0;
    const open = async (page) => {
      if (writes() === 3 && ++checks === 2)
        page.once('close', () => setTimeout(() => { read().title = 'Late'; }, 450));
    };
    await assert.rejects(
      replay(context, { ...recording, settleMs: 800 }, 'serial:first', open, reader),
      helper ? /stored values disagree/ : /changed after closing/,
    );
    assert.equal(writes(), 3);
  });
}

for (const key of ['userid', 'id[]', 'title']) {
  test('checks the serialized value of ' + key + ' before posting', async (t) => {
    const { context, url, edit, writes } = await editor(t, 'multipart/form-data');
    const setup = (page) => page.locator('form').evaluate((form) => {
      form.insertAdjacentHTML('beforeend',
        '<input type="hidden" name="userid" value="42">' +
        '<input type="hidden" name="id[]" value="1"><input type="hidden" name="id[]" value="2">',
      );
    });
    const { recording } = await capture(context, url, edit, setup);
    const open = async (page) => {
      await setup(page);
      await page.locator('form').evaluate((form, key) => {
        form.addEventListener('formdata', (event) => event.formData.set(key, '3'));
      }, key);
    };
    await assert.rejects(replay(context, recording, 'serial:first', open),
      key === 'title' ? /Blocked a form submission with an unexpected/ : /submitted ID fields changed/);
    assert.equal(writes(), 1);
  });
}

test('waits for the setup tab to flush before starting a scenario', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const { recording } = await capture(context, url, edit, undefined, read);
  let first = true;
  const open = async (page) => {
    if (first) page.once('close', () => setTimeout(() => { read().title = 'Late'; }, 450));
    first = false;
  };
  await assert.rejects(
    replay(context, { ...recording, settleMs: 800 }, 'serial:first', open, read),
    /Reset failed/,
  );
  assert.equal(writes(), 1);
});

test('allows an iframe to load while clicking Save', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) => page.locator('button').evaluate((button) => {
    button.onmousedown = () => {
      const frame = document.createElement('iframe');
      frame.src = '/frame';
      document.body.append(frame);
    };
  });
  const { recording } = await capture(context, url, edit, open, read);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('blocks cross-origin form writes but allows requests from the landing page', async (t) => {
  const { context, url, edit, read } = await editor(t, 'application/x-www-form-urlencoded');
  let posts = 0;
  const other = createServer((req, res) => {
    if (req.method === 'POST') posts++;
    res.end();
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const { recording } = await capture(context, url, edit, undefined, read);
  const open = (page) => page.locator('form').evaluate((form, target) => {
    form.onsubmit = (event) => {
      event.preventDefault();
      fetch(target, { method: 'POST', mode: 'no-cors', body: new FormData(form) });
    };
  }, 'http://127.0.0.1:' + other.address().port);
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /Blocked a form submission/);
  assert.equal(posts, 0);

  const landing = (page) => page.addInitScript((target) => {
    fetch(target, { method: 'POST', mode: 'no-cors', body: 'loaded' });
  }, 'http://127.0.0.1:' + other.address().port);
  await replay(context, recording, 'serial:first', landing, read);
  assert.equal(posts, 2);
});

test('keeps the exact icon font prefix on a Save button', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const icon = (glyph) => async (page) => {
    await page.addStyleTag({ content: 'i::before {content: "' + glyph + '"}' });
    await page.locator('button').evaluate((el) => { el.innerHTML = '<i></i> Save Changes'; });
  };
  const open = icon('\uf0c7');
  const { recording } = await capture(context, url, editSecond, open, read);
  assert.equal(recording.button, '\uf0c7 Save Changes');
  await assert.rejects(replay(context, recording, 'serial:first', icon('\uf014'), read), /recorded Save/);
  assert.equal(writes(), 1);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('checks the companion request before a scripted second click submits the form', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  let companion = 0;
  const open = (keyword) => async (page) => {
    await page.route('**/keywords', (route) => {
      companion++;
      return route.fulfill({ body: 'ok' });
    });
    await page.locator('button').evaluate((button, keyword) => {
      button.onclick = async (event) => {
        event.preventDefault();
        const response = await fetch('/keywords', { method: 'POST', body: new URLSearchParams({ keyword }) });
        await response.text();
        button.onclick = null;
        button.click();
      };
    }, keyword);
  };
  let checks = 0;
  const hooks = {
    verifyWrites: ([first, second], primary) => {
      checks++;
      return primary === 1 && first.status() === 200 && second.status() === 303;
    },
  };
  const { recording } = await capture(context, url, edit, open(''), read, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', open('changed'), read, undefined, hooks),
    /Blocked an unexpected write/);
  assert.equal(companion, 1);
  assert.equal(writes(), 1);
  const rejected = async (page) => {
    await open('')(page);
    await page.route(url, (route) => route.fulfill({ status: 500 }));
  };
  await assert.rejects(replay(context, recording, 'serial:first', rejected, read, undefined, hooks),
    /Write failed/);
  assert.equal(checks, 1);
  await replay(context, recording, 'serial:first', open(''), read, undefined, hooks);
  assert.equal(companion, 4);
  assert.equal(checks, 3);
  assert.equal(writes(), 3);
});

test('ignores the glyph of a hidden icon on a Save button', async (t) => {
  const { context, url, edit, read } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    await page.addStyleTag({ content: 'i::before {content: "\uf0c7"}' });
    await page.locator('button').evaluate((el) => {
      el.innerHTML = '<i style="visibility:hidden"></i>Save';
    });
  };
  const { recording } = await capture(context, url, edit, open, read);
  assert.equal(recording.button, 'Save');
  await replay(context, recording, 'serial:first', open, read);
});

test('pins the complete form query without saving it in the recording', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const target = (search) => (page) => page.locator('form').evaluate((form, query) => {
    form.action = '/save' + query;
  }, search);
  const open = target('?mode=profile&id=42&id=private');
  const { recording } = await capture(context, url, edit, open, read);
  assert.match(recording.formQuery, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(recording), /private|mode=|profile/);
  for (const query of ['', '?mode=profile&id=42', '?mode=profile&id=private&id=42']) {
    await assert.rejects(replay(context, recording, 'serial:first', target(query), read), /form destination/);
  }
  const late = async (page) => {
    await open(page);
    await page.locator('form').evaluate((form) => {
      form.onsubmit = (event) => {
        event.preventDefault();
        form.action = '/save?mode=profile&id=43';
        form.submit();
      };
    });
  };
  await assert.rejects(replay(context, recording, 'serial:first', late, read), /Blocked a form/);
  assert.equal(writes(), 1);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

function separateForms(mode) {
  return (page) => page.locator('form').evaluate((form, mode) => {
    form.insertAdjacentHTML('beforebegin', '<form action="/other" method="post"><button>Save</button></form>');
    if (mode === 'split') form.before(form.querySelector('textarea'));
    if (mode === 'native') return;
    form.onsubmit = (e) => {
      e.preventDefault();
      const xhr = new XMLHttpRequest();
      xhr.open('POST', mode === 'other' ? '/other' : form.action);
      xhr.send(new URLSearchParams(new FormData(form)));
    };
  }, mode);
}

async function editScoped(page) {
  await page.getByTestId('heading').fill('Final');
  await page.locator('textarea').fill('Three\nFour');
  await page.locator('form:has(textarea) button').click();
}

for (const mode of ['native', 'xhr']) {
  test('scopes identical Save buttons to the edited form for ' + mode, async (t) => {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    const open = separateForms(mode);
    const { recording } = await capture(context, url, editScoped, open, read);
    assert.equal(recording.buttonScope, 'form');
    assert.equal(recording.formPost, mode === 'native' ? true : 'xhr');
    await assert.rejects(replay(context, recording, 'serial:first', separateForms('split'), read), /recorded Save/);
    await assert.rejects(replay(context, recording, 'serial:first', separateForms('other'), read), /Blocked a form/);
    assert.equal(writes(), 1);
    await replay(context, recording, 'serial:first', open, read);
    assert.equal(writes(), 3);
  });
}

function toolbar(mode) {
  return (page) => page.locator('form').evaluate((form, mode) => {
    form.action = '/save?section=category&id=42';
    form.querySelector('button').remove();
    form.insertAdjacentHTML('beforeend', '<input type="hidden" name="task">');
    form.insertAdjacentHTML('beforebegin', '<div task="category.apply"><button type="button">Save</button></div>');
    const button = document.querySelector('button');
    if (mode === 'other') button.parentElement.setAttribute('task', 'category.save');
    button.onclick = () => {
      const submit = document.createElement('input');
      submit.type = 'submit';
      submit.hidden = mode !== 'visible';
      form.elements.namedItem('task').value = button.parentElement.getAttribute('task');
      if (mode === 'late') form.addEventListener('formdata', (e) => e.formData.set('task', 'category.remove'));
      form.appendChild(submit).click();
      submit.remove();
    };
  }, mode);
}

test('checks a toolbar action and the submitted task on a delegated save', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = toolbar('save');
  const { recording } = await capture(context, url, edit, open, read);
  assert.equal(recording.task, 'category.apply');
  await assert.rejects(replay(context, recording, 'serial:first', toolbar('other'), read), /form destination/);
  await assert.rejects(replay(context, recording, 'serial:first', toolbar('late'), read), /Blocked a form submission with an unexpected/);
  assert.equal(writes(), 1);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('declines a toolbar that clicks a second visible button', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  await assert.rejects(capture(context, url, edit, toolbar('visible'), read), /one Save click/);
  assert.equal(writes(), 1);
});

test('keeps a single fetch save from a toolbar with a task attribute', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    await toolbar('save')(page);
    await page.locator('button').evaluate((button) => {
      button.onclick = () => fetch('/', { method: 'POST', body: new FormData(document.querySelector('form')) });
    });
  };
  const { recording } = await capture(context, url, edit, open, read);
  assert.equal(recording.task, undefined);
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('blocks a change to the scoped XHR query or submitted ID before sending', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (change) => async (page) => {
    await separateForms('xhr')(page);
    await page.locator('form:has(textarea)').evaluate((form, change) => {
      form.action = '/?mode=edit';
      form.insertAdjacentHTML('beforeend', '<input type="hidden" name="id" value="42">');
      form.addEventListener('formdata', (event) => {
        if (change === 'id') event.formData.set('id', '43');
      });
      if (change === 'query') form.querySelector('button').onclick = () => { form.action = '/?mode=other'; };
    }, change);
  };
  const { recording } = await capture(context, url, editScoped, open('none'), read);
  for (const change of ['id', 'query']) {
    await assert.rejects(replay(context, recording, 'serial:first', open(change), read),
      /Blocked a form|recorded Save/);
    assert.equal(writes(), 1);
  }
});

test('declines a scoped XHR submitted without the demonstrated button', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = async (page) => {
    await separateForms('xhr')(page);
    await page.locator('form:has(textarea) button').evaluate((button) => {
      button.onclick = (event) => {
        event.preventDefault();
        button.form.requestSubmit();
      };
    });
  };
  await assert.rejects(capture(context, url, editScoped, open, read), /form POST/);
  assert.equal(writes(), 1);
});

function spanEditor(change) {
  return (page) => page.locator('form').evaluate((form, change) => {
    form.querySelector('button').remove();
    const span = document.createElement('span');
    span.id = 'album-save';
    span.innerHTML = '<i></i>Save settings';
    form.after(span);
    const id = document.createElement('input');
    id.name = 'category_id';
    id.type = 'hidden';
    id.value = change === 'id' ? '43' : '42';
    if (change !== 'missing') form.append(id);
    span.onclick = () => {
      const request = new XMLHttpRequest();
      request.open('POST', change === 'method' ? '/?method=move' : '/?method=edit');
      request.send(new URLSearchParams(new FormData(form)));
    };
    if (change === 'dirty') {
      span.setAttribute('aria-disabled', 'true');
      span.textContent = 'Saved';
      form.oninput = () => setTimeout(() => {
        span.textContent = 'Save settings';
        span.removeAttribute('aria-disabled');
      }, 300);
    }
    if (change === 'disabled') span.setAttribute('aria-disabled', 'true');
    if (change === 'label') span.textContent = 'Save copy';
    if (change === 'duplicate') span.after(span.cloneNode(true));
  }, change);
}

async function editSpan(page) {
  await page.getByTestId('heading').fill('Final');
  await page.locator('textarea').fill('Three\nFour');
  await page.locator('#album-save').filter({ hasText: /^Save(?: settings)?$/ }).click();
}

test('pins a roleless span to the observed form ID and XHR action', async (t) => {
  const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const open = spanEditor('dirty');
  const { recording } = await capture(context, url, editSpan, open, read);
  assert.equal(recording.span, true);
  assert.doesNotMatch(JSON.stringify(recording), /method=edit|category_id/);
  for (const change of ['method', 'id', 'missing', 'duplicate', 'label', 'disabled']) {
    await assert.rejects(replay(context, recording, 'serial:first', spanEditor(change), read),
      /Blocked a form|recorded Save/);
    assert.equal(writes(), 1, change);
  }
  await replay(context, recording, 'serial:first', open, read);
  assert.equal(writes(), 3);
});

test('requires an independent reader and an ID for a span save', async (t) => {
  for (const mode of ['missing', 'normal']) {
    const { context, url, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
    await assert.rejects(capture(context, url, editSpan, spanEditor(mode), mode === 'missing' ? read : undefined),
      /non-button Save/);
    assert.equal(writes(), 1);
  }
});

test('keeps the native submitter when a span forwards the click', async (t) => {
  const { context, url, read } = await editor(t, 'application/x-www-form-urlencoded');
  const open = (page) => page.evaluate(() => {
    const span = document.createElement('span');
    span.id = 'album-save';
    span.textContent = 'Save';
    span.onclick = () => document.querySelector('button').click();
    document.body.append(span);
  });
  const { recording } = await capture(context, url, editSpan, open, read);
  assert.equal(recording.span, undefined);
  assert.equal(recording.formPost, true);
});

test('blocks a rotating form build ID before replay writes', async (t) => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  let visits = 0;
  const open = page => page.locator('form').evaluate((form, visit) => {
    form.insertAdjacentHTML('beforeend', '<input type="hidden" name="form_build_id" value="build-' + visit + '">');
  }, ++visits);
  const { recording } = await capture(context, url, edit, open, read);
  await assert.rejects(replay(context, recording, 'serial:first', open, read), error => {
    assert.match(error.message, /submitted ID fields changed/);
    assert.doesNotMatch(error.message, /form_build_id|build-/);
    return true;
  });
  assert.equal(writes(), 1);
});

test('binds Drupal builds to one node, one submission and the original form identity', async t => {
  const { context, url, edit, read, writes } = await editor(t, 'application/x-www-form-urlencoded');
  const hooks = { drupalNodeId: 7 };
  let visits = 0;
  let change = '';
  const open = async page => {
    await page.goto(url + 'node/' + (change === 'node' ? 8 : 7) + '/edit' + (change === 'query' ? '?other' : ''));
    await page.locator('form').evaluate((form, { change, visit }) => {
      const build = 'form-' + String(visit).padStart(43, '0');
      form.insertAdjacentHTML('afterbegin',
        '<input type="hidden" name="form_id" value="node_page_edit_form">' +
        '<input type="hidden" name="form_build_id" value="' + build + '">' +
        '<input type="hidden" name="author_id" value="19">');
      if (change === 'duplicate') form.append(form.elements.form_build_id.cloneNode());
      if (change === 'type') form.elements.form_id.value = 'node_article_edit_form';
      if (change === 'owner') form.elements.author_id.value = '20';
      if (change === 'input') form.oninput = () => { form.elements.form_build_id.value = 'form-' + 'x'.repeat(43); };
      if (change === 'late') form.onsubmit = () => { form.elements.form_build_id.value = 'form-' + 'x'.repeat(43); };
    }, { change, visit: ++visits });
  };
  await assert.rejects(capture(context, url, edit, open, undefined, hooks), /with read/);
  await assert.rejects(capture(context, url, edit, open, read, { drupalNodeId: 8 }), /selected node/);
  assert.equal(writes(), 0);
  const { recording } = await capture(context, url, edit, open, read, hooks);
  assert.equal(recording.drupalNodeId, 7);
  assert.doesNotMatch(JSON.stringify(recording), /form-0000|node_page_edit_form/);
  const run = () => replay(context, structuredClone(recording), 'serial:first', open, read, undefined, hooks);
  await assert.rejects(replay(context, recording, 'serial:first', open, read), /recorded Drupal node ID/);
  await assert.rejects(replay(context, recording, 'serial:first', open, read, undefined, { drupalNodeId: 8 }),
    /recorded Drupal node ID/);
  change = 'input';
  await assert.rejects(run(), /changed after opening/);
  change = 'query';
  await assert.rejects(run(), /destination changed/);
  for (change of ['node', 'duplicate', 'type', 'owner', 'late']) {
    await assert.rejects(run(), /selected node|Blocked a form submission/);
    assert.equal(writes(), 1);
  }
  change = '';
  await run();
  assert.equal(writes(), 3);
  assert.equal(context.pages().length, 0);
});
